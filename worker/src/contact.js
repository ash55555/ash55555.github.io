// The "Send Ash a Message" form (the Contact section on Ash's page, and the Contact link in the footer).
//
// Anyone can send one, signed in or not. Each message is saved here first, then emailed to Ash
// (ADMIN_NOTIFY_EMAIL) with the visitor's address as the reply-to, so pressing Reply answers them.
// Ash's own address never reaches the page.

import { cfg, escapeHtml } from './pay.js';

const PER_HOUR = 5;          // from one visitor
const EMAILS_PER_DAY = 40;   // past this, messages are still saved and shown in the admin page, only not emailed

function json(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders } });
}

function clean(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function emailHtml(from, message) {
  return `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#241a3d">
    <p style="margin:0 0 4px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#9b6dff;font-weight:700">Message from your site</p>
    <h2 style="margin:0 0 12px">${escapeHtml(from)} wrote to you</h2>
    <p style="line-height:1.55">${escapeHtml(message).replace(/\n/g, '<br>')}</p>
    <p style="font-size:13px;color:#6b5f86">Press Reply to answer them. Your reply goes straight to ${escapeHtml(from)}.</p>
  </div>`;
}

export async function handleContact(request, env, corsHeaders, origin, sendEmail) {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, corsHeaders);
  if (!origin) return json({ error: 'Origin not allowed' }, 403, corsHeaders);
  let body;
  try { body = await request.json(); } catch { body = null; }
  if (!body || typeof body !== 'object') return json({ error: 'Invalid JSON body' }, 400, corsHeaders);

  if (body._gotcha) return json({ ok: true }, 200, corsHeaders); // a hidden field only bots fill in

  const email = clean(body.email, 120).toLowerCase();
  const message = clean(body.message, 5000);
  if (!/^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/.test(email)) return json({ error: 'Please enter a valid email address.' }, 400, corsHeaders);
  if (message.length < 2) return json({ error: 'Please write a message first.' }, 400, corsHeaders);

  const ipHash = await sha256('contact:' + (request.headers.get('CF-Connecting-IP') || '') + ':' + (env.ADMIN_UID || ''));
  const now = new Date();
  const hourAgo = new Date(now.getTime() - 3600000).toISOString();
  const dayAgo = new Date(now.getTime() - 86400000).toISOString();
  const seen = await env.DB.prepare(
    'SELECT COUNT(*) AS today, COALESCE(SUM(CASE WHEN created_at > ?1 AND (ip_hash=?2 OR email=?3) THEN 1 ELSE 0 END), 0) AS mine FROM contact_messages WHERE created_at > ?4'
  ).bind(hourAgo, ipHash, email, dayAgo).first();
  if (seen && seen.mine >= PER_HOUR) return json({ error: 'Ash already has your messages. If you need to add something, please try again in an hour.' }, 429, corsHeaders);

  const saved = await env.DB.prepare('INSERT INTO contact_messages (created_at, email, message, ip_hash, emailed) VALUES (?,?,?,?,0)')
    .bind(now.toISOString(), email, message, ipHash).run();

  const mode = cfg(env).mode;
  try {
    await env.DB.prepare('INSERT INTO notifications (created_at, mode, kind, game, title, body, read) VALUES (?,?,?,?,?,?,0)')
      .bind(now.toISOString(), mode, 'contact', null, `Message from ${email}`.slice(0, 200), message.slice(0, 1500)).run();
  } catch (err) { console.error('contact notice not saved', err && err.message); }

  if (mode === 'live' && env.ADMIN_NOTIFY_EMAIL && (!seen || seen.today < EMAILS_PER_DAY)) {
    try {
      await sendEmail(env, env.ADMIN_NOTIFY_EMAIL, `Message from ${email}`, emailHtml(email, message), { reply_to: email });
      await env.DB.prepare('UPDATE contact_messages SET emailed=1 WHERE id=?').bind(saved.meta.last_row_id).run();
    } catch (err) { console.error('contact email failed', err && err.message); }
  }
  return json({ ok: true }, 200, corsHeaders);
}
