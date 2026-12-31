// The player page. Games listed in REAL_GAMES talk to the Worker (real card-on-file
// booking, skipping, leaving). Everything else on this page still runs on sample
// data for preview.

const CAMPAIGN_NAMES = {
  "flying-city": "The Prophecy of the Flying City",
  "curse-of-strahd": "Curse of Strahd",
  "ravenloft-undead-survival": "Ravenloft: Undead Survival",
  "crooked-moon": "The Crooked Moon",
  "witchlight": "The Wild Beyond the Witchlight",
};
const query = new URLSearchParams(window.location.search);
if (!query.has("campaign") && !["localhost", "127.0.0.1"].includes(window.location.hostname)) window.location.replace("profile.html");
const hasGame = query.has("campaign");
// Preview = this computer only. On the live site the pretend parts (fake checkout, fake skip/leave) stay hidden.
const preview = ["localhost", "127.0.0.1"].includes(window.location.hostname) && query.get("live") !== "1";
const num = (key, fallback) => { const n = parseInt(query.get(key), 10); return Number.isNaN(n) ? fallback : n; };
const campaignName = CAMPAIGN_NAMES[query.get("campaign")] || "The Test Table";
const groupName = query.get("group") || "";
const TEST_GAME = {
  title: hasGame ? campaignName + (groupName ? " · " + groupName : "") : "The Test Table",
  eyebrow: hasGame ? "Campaign" : "Test Table",
  day: num("day", 3), hour: num("hour", 18), minute: num("minute", 0), offset: num("offset", 1),
  freq: query.get("freq") === "biweekly" ? "biweekly" : query.get("freq") === "once" ? "once" : "weekly", anchor: query.get("anchor") || null,
  seatsMax: num("max", 5), seatsMin: num("min", 3), price: num("price", 10), // price here is only what is DISPLAYED; the Worker decides what is charged
  serviceFee: 0, // a brand-new Game Master's players pay this on top, shown as its own line below; 0 for everyone else
};
// Games that use real Whop checkout (through the Worker). Others still use the pretend checkout.
const WORKER_URL = "https://ash-tabletop-announcements.ash-tabletop.workers.dev";
const gameKey = query.get("campaign") + (query.get("slot") ? "::" + query.get("slot") : "");
// Captured right when a player books a seat, so their very first reminder email
// already shows the game time in their own zone instead of a generic UTC list.
const TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; } })();
const realGame = hasGame; // every game booking goes through the Worker

// CAMPAIGN_NAMES only knows the site's 5 original campaigns; anything made
// later through the admin Campaigns tab isn't in it, and would otherwise
// show the "Test Table" placeholder title instead of its real name. This
// looks the real title up from the content database for any campaign
// CAMPAIGN_NAMES doesn't recognize, then re-renders once it's back.
if (hasGame && !CAMPAIGN_NAMES[query.get("campaign")]) {
  fetch(WORKER_URL + '/content/public?slug=' + encodeURIComponent(query.get("campaign")))
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      if (!d || !d.title) return;
      TEST_GAME.title = d.title + (groupName ? " · " + groupName : "");
      TEST_GAME.eyebrow = "Campaign";
      if (typeof renderGame === 'function') renderGame();
    })
    .catch(() => { /* keeps showing "The Test Table" rather than nothing */ });
}
const planLink = null;
let me = null;
let joinSeats = 1; // how many seats the player is booking (1 up to the open seats)
let serverState = null; // what the Worker says about this player and this game
let publicState = null; // the table as any visitor sees it (no sign-in needed)
let bookingClosed = false; // true when the Worker says online booking is not open to this person yet
if (query.get("embed") === "1") document.body.classList.add("pp-embed");
const OTHER_TOKENS = ["dagger", "elf", "bat", "dice", "wizard"];
const SAMPLE_OTHERS = Array.from({ length: hasGame ? num("filled", 0) : 0 }, (_, i) => ({ name: "Player", token: OTHER_TOKENS[i % OTHER_TOKENS.length] }));
const TOKENS = [
  { id: 'dragon', emoji: '🐉', color: '#6b46c1' },
  { id: 'wizard', emoji: '🧙', color: '#2f5fa8' },
  { id: 'dagger', emoji: '🗡️', color: '#8a3b3b' },
  { id: 'elf', emoji: '🧝', color: '#2f7a5a' },
  { id: 'bat', emoji: '🦇', color: '#4a3a6b' },
  { id: 'dice', emoji: '🎲', color: '#a8702f' },
];

const $ = (id) => document.getElementById(id);
const store = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* preview only */ }
  },
};

let profile = store.get('pp-profile', { name: '', token: 'wizard', about: '' });
let view = query.get("paid") === "1" ? "joined" : "notjoined";
let skippedIdx = new Set();
let onConfirm = null;
let dmName = 'Ash'; // replaced by personalizeDm() on another Game Master's table

function tokenById(id) { return TOKENS.find((t) => t.id === id) || TOKENS[0]; }

// Matches worker/src/pay.js's nextStart/upcoming: weekly by default, every 14 days from
// TEST_GAME.anchor (a real "YYYY-MM-DD" date) when biweekly, or just that one date and
// nothing else when TEST_GAME.freq is "once".
function upcomingSessions(count) {
  const utcHour = TEST_GAME.hour - TEST_GAME.offset;
  const targetDay = (TEST_GAME.day + (utcHour < 0 ? -1 : 0) + 7) % 7;
  const hasAnchor = (TEST_GAME.freq === 'biweekly' || TEST_GAME.freq === 'once') && TEST_GAME.anchor;
  const anchorMatch = hasAnchor ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(TEST_GAME.anchor) : null;
  const anchorTs = anchorMatch ? Date.UTC(+anchorMatch[1], +anchorMatch[2] - 1, +anchorMatch[3], utcHour, TEST_GAME.minute) : null;
  if (TEST_GAME.freq === 'once') return anchorTs != null && anchorTs > Date.now() ? [new Date(anchorTs)] : [];
  const out = [];
  const now = new Date();
  // 400 days, not 60: a table that opens months out still needs its first real
  // session to turn up when something is filtering for one on/after that date.
  for (let i = 0; i < 400 && out.length < count; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + i, utcHour, TEST_GAME.minute));
    if (d.getUTCDay() !== targetDay || d.getTime() <= now.getTime()) continue;
    if (anchorTs == null) { out.push(d); continue; }
    const sinceAnchorDays = Math.round((d.getTime() - anchorTs) / 86400000);
    if (((sinceAnchorDays % 14) + 14) % 14 === 0) out.push(d);
  }
  return out;
}

const fmtDay = (d) => d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
const fmtTime = (d) => {
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const tz = typeof friendlyTimeZone === 'function' ? friendlyTimeZone(d) : '';
  return time + (tz ? ' ' + tz : '');
};
const weekdayName = (d) => d.toLocaleDateString(undefined, { weekday: 'long' });

function tokenEl(id, size) {
  const t = tokenById(id);
  const el = document.createElement('div');
  el.className = 'pp-token ' + size;
  el.style.setProperty('--tk', t.color);
  el.textContent = t.emoji;
  el.setAttribute('aria-hidden', 'true');
  return el;
}

function renderProfile() {
  const grid = $('pp-token-grid');
  grid.innerHTML = '';
  TOKENS.forEach((t) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pp-token-choice';
    b.style.setProperty('--tk', t.color);
    b.textContent = t.emoji;
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-label', t.id + ' token');
    b.setAttribute('aria-checked', String(profile.token === t.id));
    b.addEventListener('click', () => { profile.token = t.id; renderProfile(); renderHeader(); renderRoster(); });
    grid.appendChild(b);
  });
  $('pp-name').value = profile.name;
  $('pp-about').value = profile.about;
}

function renderHeader() {
  const name = profile.name.trim() || 'Player';
  $('pp-welcome-title').textContent = 'Welcome, ' + name + '!';
  const holder = $('pp-welcome-token');
  const t = tokenById(profile.token);
  holder.style.setProperty('--tk', t.color);
  holder.textContent = t.emoji;
  const sub = {
    notjoined: 'Pick a game below to grab your seat.',
    joined: "You're in! Here's everything about your table.",
    skipped: "You're skipping next week. See you the week after!",
    left: 'You left the game. You can join again any time.',
  };
  $('pp-welcome-sub').textContent = sub[view];
}

function renderRoster() {
  const list = $('pp-roster');
  list.innerHTML = '';
  const add = (name, tokenId, role, avatar, pronouns, onClick) => {
    const li = document.createElement('li');
    if (onClick) {
      li.classList.add('pp-clickable');
      li.tabIndex = 0;
      li.setAttribute('role', 'button');
      li.title = 'See ' + name + "'s profile and leave a review";
      li.addEventListener('click', onClick);
      li.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick(); } });
    }
    if (avatar) {
      const holder = document.createElement('div');
      holder.className = 'pp-token pp-token-sm';
      const img = document.createElement('img');
      img.src = avatar;
      img.alt = '';
      holder.appendChild(img);
      li.appendChild(holder);
    } else {
      li.appendChild(tokenEl(tokenId, 'pp-token-sm'));
    }
    const span = document.createElement('span');
    span.textContent = name;
    li.appendChild(span);
    if (pronouns) {
      const pr = document.createElement('span');
      pr.className = 'pp-pronouns';
      pr.textContent = pronouns;
      li.appendChild(pr);
    }
    if (role) {
      const r = document.createElement('span');
      r.className = 'pp-role';
      r.textContent = role;
      li.appendChild(r);
    }
    list.appendChild(li);
  };
  const table = realGame ? (serverState || publicState) : null;
  const dm = table && table.dm;
  add(dm ? dm.name : 'Ash', dm ? dm.token : 'dragon', 'DM', dm && dm.avatar, dm && dm.pronouns, openDmProfile);
  const seats = seatNumbers();
  if (table) {
    const named = table.roster.reduce((n, p) => n + Math.max(1, p.seats || 1), 0);
    const anonymous = Math.max(0, seats.filled - named);
    for (let i = 0; i < anonymous; i++) add('Player', OTHER_TOKENS[i % OTHER_TOKENS.length]);
    table.roster.forEach((p) => {
      add(p.name + (p.you ? ' (you)' : ''), p.token || 'dice', null, p.avatar, p.pronouns);
      for (let k = 1; k < (p.seats || 1); k++) add(p.name + ' + ' + k, 'dice');
    });
  } else {
    SAMPLE_OTHERS.forEach((p) => add(p.name, p.token));
    if (view === 'joined' || view === 'skipped') add((profile.name.trim() || 'Player') + ' (you)', profile.token);
    if (view === 'joined' || view === 'skipped') for (let k = 1; k < joinSeats; k++) add((profile.name.trim() || 'Player') + ' + ' + k, 'dice');
  }
  const filled = seats.filled;
  const open = seats.max - filled;
  for (let i = 0; i < Math.min(open, 2); i++) {
    const li = document.createElement('li');
    li.className = 'pp-open';
    li.textContent = 'Open seat';
    list.appendChild(li);
  }
  if (open > 2) {
    const li = document.createElement('li');
    li.className = 'pp-open';
    li.textContent = '+' + (open - 2) + ' more open';
    list.appendChild(li);
  }
  $('pp-seats').textContent = filled + ' of ' + seats.max + ' filled';
  $('pp-seatbar-fill').style.width = (filled / seats.max) * 100 + '%';
  renderMinPlayers(filled, seats.max, seats.min);
}

// The line on the seat bar showing how many players it takes to start the game.
function renderMinPlayers(filled, max, min) {
  const fact = $('pp-seats-fact');
  const marker = $('pp-seat-min');
  const status = $('pp-seat-status');
  const need = Math.max(0, min - filled);
  const go = need === 0;
  fact.classList.toggle('pp-go', go);
  marker.style.left = Math.min(100, (min / max) * 100) + '%';
  $('pp-seat-min-label').textContent = go ? '\u2713 ' + min + ' needed' : min + ' to start';
  status.textContent = go
    ? 'The game is a go. Enough players have joined!'
    : need + ' more player' + (need === 1 ? '' : 's') + ' and the game starts.';
}

// Seat counts: the Worker's numbers for real games once we have them, sample numbers otherwise.
function seatNumbers() {
  const known = realGame ? (serverState || publicState) : null;
  if (known) return { filled: known.seats.filled, max: known.seats.max, min: known.seats.min || TEST_GAME.seatsMin };
  const mine = view === 'joined' || view === 'skipped';
  return { filled: SAMPLE_OTHERS.length + (mine ? joinSeats : 0), max: TEST_GAME.seatsMax, min: TEST_GAME.seatsMin };
}

// How many seats this player holds (or is about to book), and what they pay per session for all of them.
const seatCount = () => (serverState && serverState.joined ? Math.max(1, serverState.mySeats || 1) : joinSeats);
const tot = () => Math.round(TEST_GAME.price * seatCount() * 100) / 100;
const fee = () => Math.round(TEST_GAME.serviceFee * seatCount() * 100) / 100;
const totWithFee = () => Math.round((tot() + fee()) * 100) / 100;

function syncSeatPicker() {
  const box = $('pp-seatpick');
  const note = $('pp-seatpick-note');
  const updating = !!(serverState && serverState.joined);
  const n = seatNumbers();
  const room = Math.max(1, n.max - n.filled); // most seats this player can book right now
  if (joinSeats > room) joinSeats = room;
  if (joinSeats < 1) joinSeats = 1;
  box.hidden = updating || room < 2;
  note.hidden = true;
  $('pp-seat-n').textContent = joinSeats;
  $('pp-seat-minus').disabled = joinSeats <= 1;
  $('pp-seat-plus').disabled = joinSeats >= room;
  const each = TEST_GAME.price;
  $('pp-seatpick-sub').textContent = joinSeats === 1
    ? '1 seat · $' + each + ' per session. Bringing friends? Add a seat for each.'
    : joinSeats + ' seats · $' + (Math.round(each * joinSeats * 100) / 100) + ' per session ($' + each + ' each)';
}
function setJoinSeats(v) {
  joinSeats = v;
  syncSeatPicker();
  renderAll();
  fillBooking();
}
$('pp-seat-minus').addEventListener('click', () => setJoinSeats(joinSeats - 1));
$('pp-seat-plus').addEventListener('click', () => setJoinSeats(joinSeats + 1));

// Cards are charged one hour after a session starts.
const CHARGE_DELAY_MS = 60 * 60 * 1000;
const afterHour = (d) => new Date(d.getTime() + CHARGE_DELAY_MS);

// dmName comes from a Game Master's own profile name, which already can't contain a tag today --
// but this HTML is built as a raw string, not real DOM nodes, so it gets escaped here too rather
// than trusting that a completely different file keeps sanitizing it forever.
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function billingHtml(next) {
  const nc = afterHour(next);
  return '<strong>You will be charged $' + totWithFee() + ' USD on ' + fmtDay(nc) + ' at ' + fmtTime(nc) + '.</strong>' +
    (fee() > 0 ? '<span>That is $' + tot() + ' for the session plus a $' + fee() + ' service fee.</span>' : '') +
    (seatCount() > 1 ? '<span>That is ' + seatCount() + ' seats at $' + TEST_GAME.price + ' each.</span>' : '') +
    '<span>Then again every ' + weekdayName(nc) + ' at ' + fmtTime(nc) + ', one hour after each session starts.</span>' +
    '<span>Billing begins once ' + escapeHtml(dmName) + ' starts the game (it needs enough players). If it has not started by then, you are not charged.</span>' +
    '<span>Skip a week and you are not charged for it. Leave any time and billing stops.</span>';
}

// On another Game Master's table the page speaks about that Game Master, not about Ash.
function personalizeDm() {
  const table = realGame ? (serverState || publicState) : null;
  const dm = table && table.dm;
  if (!dm || !dm.slug || dm.slug === 'ash') return;
  const name = dm.name || 'your Game Master';
  dmName = name;
  const sub = document.querySelector('#pp-game-card .pp-muted');
  if (sub) sub.textContent = 'A game run by ' + name;
  const ask = document.querySelector('.pp-talk span');
  if (ask) ask.textContent = 'Chat with ' + name + ' first. No pressure, no commitment.';
  const link = document.querySelector('.pp-talk a');
  if (link) {
    link.href = '/profile.html?with=' + encodeURIComponent(dm.slug) + '#me-messages';
    link.removeAttribute('target');
    for (const n of link.childNodes) if (n.nodeType === 3 && n.textContent.trim()) n.textContent = ' Message ' + name + ' ';
  }
  const closed = $('pp-join-closed');
  if (closed) closed.textContent = 'Online booking for this group is opening soon. Tap Message ' + name + ' above and they will save you a seat.';
  // Only touch a paragraph that actually says "Message Ash" -- re-stamping every .pp-fineprint
  // paragraph via textContent, even ones that don't match, was flattening other paragraphs'
  // nested HTML (links, the <span> the consent price lives in) back to plain text on every
  // render, which broke booking for any other Game Master's campaign.
  // Changing only the bits of text themselves keeps all of that in place.
  const walk = document.createTreeWalker(document.querySelector('main') || document.body, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    const n = walk.currentNode;
    if (!/essage Ash\b|Ash's discretion/.test(n.data) || /^(SCRIPT|STYLE)$/.test(n.parentNode.nodeName)) continue;
    n.data = n.data.replace(/(essage )Ash\b/g, (m, word) => word + name).replace(/Ash's discretion/g, () => name + "'s discretion");
  }
}

function renderGame() {
  personalizeDm();
  document.querySelectorAll('.js-price').forEach((el) => { el.textContent = TEST_GAME.price; });
  const feeSub = $("pp-fee-sub");
  if (feeSub) { feeSub.hidden = fee() <= 0; feeSub.textContent = fee() > 0 ? "+ $" + fee().toFixed(2) + " service fee" : ""; }
  $("pp-game-title").textContent = TEST_GAME.title;
  $("pp-game-eyebrow").textContent = TEST_GAME.eyebrow;
  document.title = TEST_GAME.title + " | Ash Tabletop";
  $("pp-left-title").textContent = "You left " + TEST_GAME.title + ".";
  const openSeats = seatNumbers().max - seatNumbers().filled;
  $("pp-open-seats").textContent = openSeats > 0 ? openSeats + " open seat" + (openSeats === 1 ? "" : "s") + " left. Add a payment method below to grab yours." : "This game is full right now. Talk to " + dmName + " about a spot.";
  const tableInfo = serverState || publicState;
  const opensAt = tableInfo && tableInfo.openMode === 'date' && tableInfo.openAt && new Date(tableInfo.openAt + 'T00:00:00Z').getTime() > Date.now() ? tableInfo.openAt : null;
  // Opening later is no longer a reason joining is closed: a seat can be reserved now,
  // and the real block (payouts not ready yet) still has its own message below.
  const joinClosed = (!preview && !realGame) || bookingClosed;
  if (joinClosed && openSeats > 0) $("pp-open-seats").textContent = openSeats + " open seat" + (openSeats === 1 ? "" : "s") + " left.";
  const opensNoteEl = $('pp-opens-note');
  if (opensNoteEl) {
    if (opensAt) {
      const p = opensAt.split('-').map(Number);
      const long = new Date(p[0], p[1] - 1, p[2]).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
      opensNoteEl.textContent = 'This table opens ' + long + '. Reserve your seat now — you will not be charged until sessions begin.';
    }
    opensNoteEl.hidden = !opensAt;
  }
  const full = openSeats <= 0 && view !== "joined" && view !== "skipped";
  ["pp-join-btn", "pp-rejoin-btn"].forEach((id) => { $(id).disabled = full; });
  // A table that opens later has no real session before that date, so the "next" shown
  // here is the first one on or after it, not just the nearest weekday from today.
  let sessions = upcomingSessions(opensAt ? 40 : 4);
  if (opensAt) {
    const openTs = new Date(opensAt + 'T00:00:00Z').getTime();
    const afterOpen = sessions.filter((d) => d.getTime() >= openTs);
    sessions = (afterOpen.length ? afterOpen : sessions).slice(0, 4);
  }
  const next = sessions[0];
  $('pp-when').textContent = weekdayName(next) + 's at ' + fmtTime(next);
  $('pp-when-sub').textContent = (opensAt ? 'First session: ' : 'Next: ') + fmtDay(next);

  const badge = $('pp-status-badge');
  const states = {
    notjoined: ['Not joined', ''],
    joined: ["You're in", 'in'],
    skipped: ['Skipping next week', 'warn'],
    left: ['You left', ''],
  };
  badge.textContent = states[view][0];
  badge.className = 'pp-badge ' + states[view][1];

  $('pp-join-panel').hidden = view !== 'notjoined';
  $('pp-joined-panel').hidden = !(view === 'joined' || view === 'skipped');
  $('pp-left-panel').hidden = view !== 'left';
  $('pp-join-btn').hidden = joinClosed;
  $('pp-rejoin-btn').hidden = joinClosed;
  $('pp-join-steps').hidden = joinClosed;
  $('pp-billing-preview').hidden = joinClosed;
  $('pp-join-closed').hidden = !joinClosed;
  const controlsOn = preview || realControls();
  $('pp-manage-note').hidden = controlsOn;
  $('pp-skip-fineprint').hidden = !controlsOn;
  $('pp-leave-btn').hidden = !controlsOn;

  const billing = billingHtml(next);
  $('pp-billing-preview').innerHTML = billing;
  $('pp-billing-modal').innerHTML = billing;
  const real = realControls() && serverState && serverState.joined;
  const rows = real
    ? serverState.sessions.map((s) => ({ d: new Date(s.ts), ts: s.ts, skipped: s.skipped, canChange: s.canChange, by: s.skippedBy, price: s.price }))
    : sessions.map((d, i) => ({ d, ts: null, skipped: skippedIdx.has(i), canChange: preview, by: null }));
  // Each session has its own price: a price change only starts with a certain session.
  const rowTot = (r) => (typeof r.price === 'number' ? Math.round(r.price * seatCount() * 100) / 100 : tot());
  const nextCharged = rows.find((r) => !r.skipped);
  const sessionDate = real ? (nextCharged ? nextCharged.d : null) : (view === 'skipped' ? sessions[1] : next);
  const chargeDate = sessionDate ? afterHour(sessionDate) : null;
  const card = real && serverState.card && serverState.card.last4 ? ' Card on file: ' + (serverState.card.brand || 'card') + ' ending ' + serverState.card.last4 + '.' : '';
  const notStarted = real && serverState.running === false;
  // This game moved to our new payment system after the player booked, so the card they saved before
  // cannot be used. Their seat is kept; they only need to add their card again (Update card below).
  const cardNeeded = real && serverState.cardNeeded === true;
  $('pp-billing-active').innerHTML = (cardNeeded
    ? '<strong style="color:#f2b84f">Please add your card again.</strong><span>This game now takes payment through our new payment system, so the card you saved before cannot be used. Your seat is kept. Press Update card to add it before the first session.</span>'
    : '') + '<strong>' + (notStarted
    ? "You won't be charged until " + escapeHtml(dmName) + " starts the game."
    : chargeDate
      ? 'You will be charged $' + totWithFee() + ' USD on ' + fmtDay(chargeDate) + ' at ' + fmtTime(chargeDate) + '.'
      : 'No charges are scheduled right now.') + '</strong>' +
    (notStarted && chargeDate ? '<span>After it starts: $' + totWithFee() + ' USD one hour after the start of each session you play, beginning ' + fmtDay(chargeDate) + ' at ' + fmtTime(chargeDate) + '.</span>' : '') +
    (fee() > 0 ? '<span>That is $' + tot() + ' for the session plus a $' + fee() + ' service fee.</span>' : '') +
    (seatCount() > 1 && view !== 'notjoined' ? '<span>You hold ' + seatCount() + ' seats: $' + TEST_GAME.price + ' for each.</span>' : '') +
    (card ? '<span>' + card.trim() + '</span>' : '');
  $('pp-update-card').hidden = !real;

  const list = $('pp-sessions');
  list.innerHTML = '';
  rows.forEach((row, i) => {
    const d = row.d;
    const skipped = row.skipped;
    const li = document.createElement('li');
    li.className = 'pp-session' + (skipped ? ' skipped' : '');
    const info = document.createElement('div');
    info.innerHTML = '<span class="pp-session-when">' + fmtDay(d) + ' · ' + fmtTime(d) + '</span>' +
      '<span class="pp-session-note">' + (skipped ? (row.by === 'admin' ? "Skipped by " + escapeHtml(dmName) + ". You won't be charged this week." : "Skipped. You won't be charged this week.") : 'You are playing' + (seatCount() > 1 ? ' with ' + seatCount() + ' seats' : '') + '. $' + rowTot(row) + ' USD will be charged.') + '</span>';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-ghost btn-small';
    btn.textContent = skipped ? 'Undo skip' : 'Skip this session';
    btn.addEventListener('click', () => {
      if (real) {
        const action = skipped ? 'unskip' : 'skip';
        const go = async () => {
          try {
            applyStatus(await api(action, { ts: row.ts }));
            toast(skipped ? 'Skip undone.' : "Skipped. You won't be charged for this session.");
          } catch (err) { toast(err.message); }
        };
        if (skipped) go();
        else ask('Skip ' + fmtDay(d) + '?', "Your seat stays yours and you won't be charged for this session.", go);
        return;
      }
      if (skipped) { skippedIdx.delete(i); syncView(); return; }
      ask('Skip ' + fmtDay(d) + '?', "Your seat stays yours and you won't be charged for this session.", () => { skippedIdx.add(i); syncView(); });
    });
    if (row.canChange) li.append(info, btn); else li.append(info);
    list.appendChild(li);
  });
}

const realControls = () => realGame && !!me;

async function api(action, extra) {
  const idToken = await me.getIdToken();
  const res = await fetch(WORKER_URL + '/pay/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...(extra || {}), idToken, game: gameKey }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 202) {
    const err = new Error(data.error || 'Something went wrong. Please try again.');
    err.status = res.status;
    throw err;
  }
  data._status = res.status;
  return data;
}

function applyStatus(s) {
  serverState = s;
  if (typeof s.price === 'number') TEST_GAME.price = s.price; // the real, per-campaign price, not the demo default
  TEST_GAME.serviceFee = typeof s.serviceFee === 'number' ? s.serviceFee : 0;
  if (s.joined) {
    const first = s.sessions && s.sessions[0];
    view = first && first.skipped ? 'skipped' : 'joined';
    skippedIdx = new Set();
  } else {
    view = s.left ? 'left' : 'notjoined';
    skippedIdx = new Set();
  }
  renderAll();
}

// Anyone can see who is at the table, signed in or not.
async function loadPublicTable() {
  if (!realGame) return;
  try {
    const res = await fetch(WORKER_URL + '/pay/roster?game=' + encodeURIComponent(gameKey));
    if (res.ok) {
      publicState = await res.json();
      if (typeof publicState.price === 'number') TEST_GAME.price = publicState.price;
      TEST_GAME.serviceFee = typeof publicState.serviceFee === 'number' ? publicState.serviceFee : 0;
      renderAll();
    }
  } catch (err) { /* the sample table stays on screen */ }
}

async function loadStatus() {
  if (!realControls()) return;
  try {
    const status = await api('status');
    // Someone who is already in this game goes straight to their schedule, where they can skip sessions.
    // (Not right after joining or paying, and not when they came from the schedule's own "Game page" link.)
    const justJoined = ['paid', 'setup_intent_id', 'payment_method_id', 'checkout_status', 'state_id', 'saved'].some((k) => query.has(k));
    if (status.joined && !justJoined && query.get('stay') !== '1') {
      (window.top || window).location.href = 'profile.html#me-schedule';
      return;
    }
    applyStatus(status);
  } catch (err) {
    // 403 = online booking is not open to this account yet: show the "opening soon" note instead of a Join button.
    if (err.status === 403) { bookingClosed = true; renderAll(); }
  }
}

function syncView() {
  if (view === 'joined' || view === 'skipped') view = skippedIdx.has(0) ? 'skipped' : 'joined';
  renderAll();
}

function renderAll() {
  renderHeader();
  renderRoster();
  renderGame();
  document.querySelectorAll('.pp-previewbar [data-state]').forEach((b) => b.classList.toggle('active', b.dataset.state === view));
}

// ---------------------------------------------------------------- Ash's profile + reviews
// Clicking Ash in 'Who's at the table' opens a profile card with a review box under it.
// The box only opens up once the Worker says this player has played enough sessions.
// On this computer's preview (localhost) the three states are faked from the preview bar,
// so you can see each one without needing real sessions. Nothing there is saved.
const PREVIEW_REVIEWS = {
  locked: { signedIn: true, sessions: 0, needed: 1, eligible: false, review: null },
  ready: { signedIn: true, sessions: 6, needed: 1, eligible: true, review: null },
  done: { signedIn: true, sessions: 6, needed: 1, eligible: true, review: { rating: 5, tags: ['Sets the mood', 'Always prepared'], comment: 'Best table I have played at. Ash makes every session feel like a movie.' } },
};
let previewReview = 'locked';

async function reviewApi(action, extra) {
  const idToken = await me.getIdToken();
  const res = await fetch(WORKER_URL + '/review/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...(extra || {}), idToken }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
  return data;
}

// The DM this table's reviews are about: a Game Master's slug, or undefined for Ash's own games.
function reviewDmSlug() {
  const table = realGame ? (serverState || publicState) : null;
  return table && table.dm && table.dm.slug;
}

async function loadReviewState() {
  if (preview && !me) return JSON.parse(JSON.stringify({ ...PREVIEW_REVIEWS[previewReview], tags: AshReviews.DEFAULT_TAGS }));
  await authReady;
  if (!me) return { signedIn: false, needed: 1 };
  try { return { signedIn: true, ...(await reviewApi('status', { gm: reviewDmSlug() })) }; } catch (err) { return { signedIn: true, error: true }; }
}

async function deleteReview() {
  if (preview && !me) return;
  await reviewApi('delete', { gm: reviewDmSlug() });
}

async function submitReview(payload) {
  if (preview && !me) return { rating: payload.rating, tags: payload.tags, comment: payload.comment };
  return (await reviewApi('submit', { ...payload, gm: reviewDmSlug() })).review;
}

async function openDmProfile() {
  const table = realGame ? (serverState || publicState) : null;
  const dm = table && table.dm;
  const draw = (state) => AshReviews.renderDmProfile($('pp-dm-body'), {
    dm: dm || { token: 'dragon' }, name: dm ? dm.name : 'Ash', pronouns: dm && dm.pronouns, state, onSubmit: submitReview, onDelete: deleteReview,
  });
  draw({ loading: true });
  openModal('pp-dm');
  draw(await loadReviewState());
}

function openModal(id) {
  $(id).hidden = false;
  document.body.classList.add('modal-open');
  if (id === 'pp-checkout') {
    // The checkout is a page of its own. It gets its own address so the Back button comes back to the game.
    document.body.classList.add('pp-checkout-open');
    if (window.location.hash !== '#checkout') history.pushState(null, '', window.location.pathname + window.location.search + '#checkout');
    window.scrollTo(0, 0);
  }
}
function closeModals() {
  document.querySelectorAll('.modal').forEach((m) => { m.hidden = true; });
  document.body.classList.remove('modal-open');
  if (document.body.classList.contains('pp-checkout-open')) {
    document.body.classList.remove('pp-checkout-open');
    if (window.location.hash === '#checkout') history.back();
    window.scrollTo(0, 0);
  }
}
window.addEventListener('popstate', () => {
  if (document.body.classList.contains('pp-checkout-open') && window.location.hash !== '#checkout') closeModals();
});
function ask(title, text, yes) {
  $('pp-confirm-title').textContent = title;
  $('pp-confirm-text').textContent = text;
  onConfirm = yes;
  openModal('pp-confirm');
}
function toast(message) {
  const el = document.createElement('div');
  el.className = 'pp-toast';
  el.textContent = message;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2200);
}

document.querySelectorAll('.pp-previewbar [data-state]').forEach((b) => {
  b.addEventListener('click', () => {
    view = b.dataset.state;
    skippedIdx = view === 'skipped' ? new Set([0]) : new Set();
    renderAll();
  });
});
document.querySelectorAll('.pp-previewbar [data-review]').forEach((b) => {
  b.addEventListener('click', () => {
    previewReview = b.dataset.review;
    document.querySelectorAll('.pp-previewbar [data-review]').forEach((x) => x.classList.toggle('active', x === b));
    openDmProfile();
  });
});
document.querySelectorAll('.js-close').forEach((el) => el.addEventListener('click', closeModals));
document.querySelectorAll('.modal').forEach((m) => m.addEventListener('click', (e) => { if (e.target === m) closeModals(); }));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModals(); });

$('pp-save').addEventListener('click', () => {
  profile.name = $('pp-name').value.trim() || 'Player';
  profile.about = $('pp-about').value.trim();
  store.set('pp-profile', profile);
  store.set('pp-profile-set', true);
  $('pp-saved').textContent = 'Saved!';
  setTimeout(() => { $('pp-saved').textContent = ''; }, 2000);
  renderAll();
});
$('pp-name').addEventListener('input', (e) => { profile.name = e.target.value; renderHeader(); renderRoster(); });

// Resolves once Firebase has told us whether someone is signed in, so we never
// ask a signed-in player to log in just because the check hadn't finished.
let resolveAuthReady;
const authReady = new Promise((resolve) => { resolveAuthReady = resolve; });
const joinedKey = (uid) => 'pp-joined::' + gameKey + '::' + uid;

async function startJoin() {
  syncSeatPicker();
  fillBooking();
  if (!realGame) { openModal('pp-checkout'); return; }
  await authReady;
  openModal('pp-checkout');
  syncCheckoutAuth();
}

function syncCheckoutAuth() {
  const loggedIn = !!me;
  $('pp-inline-auth').hidden = loggedIn;
  $('pp-seat-info').hidden = !loggedIn;
  $('pp-checkout-go').hidden = true;
  $('pp-billing-modal').hidden = true;
  $('pp-embed').innerHTML = '';
  const note = $('pp-checkout-note');
  if (loggedIn) {
    fillBooking();
    openRealCheckout();
  } else {
    note.hidden = false;
    note.textContent = 'Log in in step 1 and your card form will appear here.';
  }
}
$('pp-join-btn').addEventListener('click', startJoin);
$('pp-update-card').addEventListener('click', startJoin);
$('pp-rejoin-btn').addEventListener('click', startJoin);

if (typeof firebase !== 'undefined' && firebase.apps.length) {
  firebase.auth().onAuthStateChanged((user) => {
    me = user;
    const navUserEl = $('nav-user');
    if (navUserEl && typeof AshNav !== 'undefined') { user ? AshNav.mount(navUserEl, user) : AshNav.unmount(navUserEl); }
    if (user && realGame) {
      if (!store.get('pp-profile-set', false)) {
        profile.name = user.displayName || (user.email || 'Player').split('@')[0];
      }
      renderProfile(); renderAll();
    }
    resolveAuthReady();
    loadStatus();
    if (realGame && !$('pp-checkout').hidden) syncCheckoutAuth();
  });
  // Popup-based Google sign-in is unreliable on phones (mobile browsers block
  // or silently swallow the popup far more than desktop does), so mobile uses
  // Firebase's own recommended alternative, a full-page redirect to Google and
  // back, instead. getRedirectResult() below catches that return trip.
  $('pp-auth-google').addEventListener('click', () => {
    const provider = new firebase.auth.GoogleAuthProvider();
    if (window.innerWidth <= 720) {
      firebase.auth().signInWithRedirect(provider);
    } else {
      firebase.auth().signInWithPopup(provider).catch((e) => { $('pp-auth-status').textContent = e.message; });
    }
  });
  firebase.auth().getRedirectResult().catch((e) => { $('pp-auth-status').textContent = e.message; });
  $('pp-auth-forgot').addEventListener('click', async () => {
    const email = $('pp-auth-email').value.trim();
    if (!email) { $('pp-auth-status').textContent = 'Type your email above first, then tap "Forgot your password?" again.'; return; }
    try { await firebase.auth().sendPasswordResetEmail(email); } catch (err) {
      if (err.code !== 'auth/user-not-found' && err.code !== 'auth/invalid-email') { $('pp-auth-status').textContent = err.message; return; }
    }
    $('pp-auth-status').textContent = 'If ' + email + ' has an account, a link to choose a new password is on its way. Check Spam too.';
  });
  // Log in or create an account, in the same box. A brand-new player has no account to log in to.
  let authMode = 'login';
  function setAuthMode(mode) {
    authMode = mode;
    const signup = mode === 'signup';
    $('pp-auth-confirm').hidden = !signup;
    $('pp-auth-confirm').required = signup;
    $('pp-auth-recaptcha').hidden = !signup;
    $('pp-auth-forgot').hidden = signup;
    $('pp-auth-pass').autocomplete = signup ? 'new-password' : 'current-password';
    $('pp-auth-submit').textContent = signup ? 'Create account' : 'Log in';
    $('pp-auth-switch').textContent = signup ? 'Already have an account? Log in' : 'New here? Create an account';
    $('pp-auth-switch-top').textContent = signup ? 'Log in instead' : 'Create a free account';
    $('pp-auth-intro').firstChild.nodeValue = signup
      ? 'Make your free Ash Tabletop account to take your seat. '
      : 'Log in to your Ash Tabletop account to continue. New here? ';
    $('pp-auth-status').textContent = '';
  }
  $('pp-auth-switch').addEventListener('click', () => setAuthMode(authMode === 'login' ? 'signup' : 'login'));
  $('pp-auth-switch-top').addEventListener('click', () => setAuthMode(authMode === 'login' ? 'signup' : 'login'));
  $('pp-auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const status = $('pp-auth-status');
    const email = $('pp-auth-email').value.trim();
    const pass = $('pp-auth-pass').value;
    if (authMode === 'login') {
      status.textContent = 'Working...';
      firebase.auth().signInWithEmailAndPassword(email, pass).catch((err) => {
        status.textContent = err.code === 'auth/user-not-found' || err.code === 'auth/invalid-credential'
          ? 'No account matches that email and password. New here? Tap "Create an account" below.'
          : err.message;
      });
      return;
    }
    if (pass.length < 6) { status.textContent = 'Choose a password with at least 6 characters.'; return; }
    if (pass !== $('pp-auth-confirm').value) { status.textContent = "Those passwords don't match."; return; }
    const token = typeof grecaptcha !== 'undefined' ? grecaptcha.getResponse() : '';
    if (!token) { status.textContent = "Please check the box to confirm you're not a robot."; return; }
    const btn = $('pp-auth-submit');
    btn.disabled = true;
    status.textContent = 'Working...';
    try {
      const API = 'https://ash-tabletop-announcements.ash-tabletop.workers.dev';
      const verify = await fetch(API + '/verify-recaptcha', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) }).then((r) => r.json());
      if (!verify.success) throw new Error("That robot check didn't go through. Please try again.");
      const cred = await firebase.auth().createUserWithEmailAndPassword(email, pass);
      cred.user.getIdToken().then((idToken) => fetch(API + '/welcome-email', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }) })).catch(() => {});
      status.textContent = '';
    } catch (err) {
      status.textContent = err.code === 'auth/email-already-in-use' ? 'That email already has an account. Tap "Log in" instead.' : err.message;
    } finally {
      btn.disabled = false;
      if (typeof grecaptcha !== 'undefined') grecaptcha.reset();
    }
  });
} else {
  resolveAuthReady();
}

function fillBooking() {
  const sessions = upcomingSessions(2);
  const next = sessions[0];
  const name = profile.name.trim() || "Player";
  const t = tokenById(profile.token);
  const tk = $("cb-token");
  tk.style.setProperty("--tk", t.color);
  tk.textContent = t.emoji;
  $("cb-name").textContent = name;
  $("cb-email").textContent = me && me.email ? me.email : "";
  $("cb-game-inline").textContent = TEST_GAME.title;
  $("cb-seat-word").textContent = seatCount() === 1 ? "One seat" : seatCount() + " seats";
  syncSeatPicker();
  $("cb-game").textContent = TEST_GAME.title;
  $("cb-dm-name").textContent = dmName;
  $("cb-when").textContent = weekdayName(next) + "s at " + fmtTime(next);
  const filled = SAMPLE_OTHERS.length;
  $("cb-seats").textContent = (filled + seatCount()) + " of " + TEST_GAME.seatsMax + " filled with you";
  const priceStr = "$" + tot().toFixed(2) + " USD";
  const totalStr = "$" + totWithFee().toFixed(2) + " USD";
  $("cb-price-line").textContent = seatCount() > 1 ? "$" + TEST_GAME.price.toFixed(2) + " USD x " + seatCount() + " players" : priceStr + " x 1 player";
  $("cb-consent-amt").textContent = totWithFee();
  $("cb-price-amount").textContent = priceStr;
  $("cb-fee-line").hidden = fee() <= 0;
  $("cb-fee-amount").textContent = "$" + fee().toFixed(2) + " USD";
  $("cb-total").textContent = totalStr + " / session";
  const nextCharge = afterHour(next);
  $("cb-charge-line").textContent = "Nothing today. " + totalStr + " on " + fmtDay(nextCharge) + " at " + fmtTime(nextCharge) + ", then every " + weekdayName(nextCharge) + " at " + fmtTime(nextCharge) + ".";
  $("cb-first").textContent = "Nothing is charged today. Your first charge is on " + fmtDay(nextCharge) + " at " + fmtTime(nextCharge) + ", one hour after the session starts.";
}

function markJoined() { closeModals(); view = 'joined'; skippedIdx = new Set(); renderAll(); toast("You're in! Welcome to the table."); }

let whopElementsPromise = null;
function loadWhopElements() {
  if (window.WhopElements) return Promise.resolve();
  if (!whopElementsPromise) {
    whopElementsPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.whop.com/elements/amber/elements.js';
      s.setAttribute('data-whop-elements', '');
      s.onload = resolve;
      s.onerror = () => reject(new Error('The payment form could not load. Please try again.'));
      document.head.appendChild(s);
    });
  }
  return whopElementsPromise;
}

// The Stripe mirror of loadWhopElements/the Whop branch of mountCardForm above -- only reached
// for a brand-new campaign whose provider is Stripe (doSetup's response carries `provider`).
let stripeJsPromise = null;
function loadStripeJs() {
  if (window.Stripe) return Promise.resolve();
  if (!stripeJsPromise) {
    stripeJsPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://js.stripe.com/v3/';
      s.onload = resolve;
      s.onerror = () => reject(new Error('The payment form could not load. Please try again.'));
      document.head.appendChild(s);
    });
  }
  return stripeJsPromise;
}

async function mountCardFormStripe(data, run) {
  const note = $('pp-checkout-note');
  try {
    await loadStripeJs();
    if (run !== checkoutRun) return;
    const stripe = window.Stripe(data.publishableKey, { stripeAccount: data.connectedAccountId });
    const elements = stripe.elements({ clientSecret: data.clientSecret });
    const paymentElement = elements.create('payment');
    paymentElement.mount($('pp-embed'));
    const submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.className = 'btn btn-primary';
    submitBtn.style.marginTop = '1em';
    submitBtn.textContent = 'Save card';
    submitBtn.addEventListener('click', async () => {
      submitBtn.disabled = true;
      note.hidden = false; note.textContent = 'Saving your card...';
      const { error, setupIntent } = await stripe.confirmSetup({ elements, redirect: 'if_required' });
      if (run !== checkoutRun) return;
      if (error) { note.textContent = error.message || 'Your card was not saved. Please try again.'; submitBtn.disabled = false; return; }
      note.hidden = true;
      finishJoin(null, run, setupIntent.id);
    });
    $('pp-embed').appendChild(submitBtn);
  } catch (err) {
    if (err.status === 403) { bookingClosed = true; closeModals(); renderAll(); return; }
    note.hidden = false; note.textContent = err.message;
  }
}

// Step 2 of booking: the player ticks the consent boxes, then Whop's secure form
// (save card only, nothing charged today) appears. Once Whop says the card is
// saved, the Worker double-checks with Whop and records the player as joined.
let checkoutRun = 0;
async function openRealCheckout() {
  fillBooking();
  const run = ++checkoutRun;
  showDone(null);
  const note = $('pp-checkout-note');
  const updating = !!(serverState && serverState.joined);
  $('pp-checkout-title').textContent = updating ? 'Update your card' : 'Confirm booking';
  $('pp-checkout-sub').textContent = "You'll add your card on our payment partner's own secure form, so your card details never touch this website.";
  $('pp-billing-modal').hidden = true;
  $('pp-checkout-go').hidden = true;
  $('pp-paid-done').hidden = true;
  $('pp-embed').innerHTML = '';
  $('pp-consent').hidden = false;
  openModal('pp-checkout');
  mountCardForm(run);
}

// The "stuck on the bank check?" box. Its starting content is kept so it can be put back after a message.
const troubleBox = $('pp-trouble');
const TROUBLE_HTML = troubleBox.innerHTML;
const TROUBLE_BUTTON_HTML = '<button type="button" class="btn btn-primary pp-trouble-btn" id="pp-trouble-btn">Reload the card form</button>';
function showTrouble(html) { troubleBox.innerHTML = html; troubleBox.hidden = false; }

async function mountCardForm(run, lenient) {
  const note = $('pp-checkout-note');
  if (lenient === true) showTrouble('<span>Reloading the card form...</span>');
  else { troubleBox.hidden = true; troubleBox.innerHTML = TROUBLE_HTML; }
  note.hidden = false;
  note.textContent = 'Getting your secure card form ready...';
  try {
    const data = await api('setup', { returnQuery: window.location.search, lenient: lenient === true, seats: joinSeats });
    // Only Whop's form gets its top cropped (see player.css); Stripe's starts with the card number.
    $('pp-embed').classList.toggle('is-stripe', data.provider === 'stripe');
    if (data.provider === 'stripe') { note.hidden = true; troubleBox.hidden = true; return mountCardFormStripe(data, run); }
    await loadWhopElements();
    if (run !== checkoutRun) return;
    const elements = window.WhopElements(data.environment === 'sandbox' ? { environment: 'sandbox' } : {});
    const session = elements.checkout.create({ checkoutConfiguration: data.configId, onComplete: () => finishJoin(data.configId, run) });
    const element = session.create('checkout', { buyerEmail: me.email, lockBuyerEmail: true, onComplete: () => finishJoin(data.configId, run) });
    element.mount($('pp-embed'));
    note.hidden = true;
    // The button is only offered on the first, strict attempt. After pressing it the player is told what changed.
    if (lenient === true) showTrouble('<span>The card form was reloaded. Please enter your card details again below. If it still fails, try another card or open this page in Chrome or Safari.</span>');
    else troubleBox.hidden = false;
    watchForSavedCard(data.configId, run);
  } catch (err) {
    if (err.status === 403) { bookingClosed = true; closeModals(); renderAll(); return; }
    note.textContent = err.message;
    if (lenient === true) showTrouble('<span>Sorry, the card form could not reload (' + (err.message || 'please try again') + '). You can try the button again.</span>' + TROUBLE_BUTTON_HTML);
  }
}

// Whop's card form can stay stuck on its verification screen even after the card was saved.
// While the form is open, quietly ask the Worker every few seconds whether the card is saved, and
// finish the join as soon as it is. Anything that is not a clear "saved" answer is ignored here.
let savedWatch = null;
function watchForSavedCard(configId, run) {
  if (savedWatch) clearInterval(savedWatch);
  const started = Date.now();
  savedWatch = setInterval(async () => {
    const dialog = document.getElementById('pp-checkout');
    if (run !== checkoutRun || finishing || !dialog || dialog.hidden || Date.now() - started > 20 * 60 * 1000) {
      if (run !== checkoutRun || !dialog || dialog.hidden || Date.now() - started > 20 * 60 * 1000) { clearInterval(savedWatch); savedWatch = null; }
      return;
    }
    try {
      const r = await api('complete', { configId, consent: true, adult: true, name: profile.name, token: profile.token, seats: joinSeats, tz: TZ });
      if (r._status === 200 && run === checkoutRun && !finishing) { clearInterval(savedWatch); savedWatch = null; finishJoin(configId, run); }
    } catch (err) { /* still waiting; stay quiet */ }
  }, 4000);
}

troubleBox.addEventListener('click', (e) => {
  if (!e.target.closest('#pp-trouble-btn')) return;
  const btn = e.target.closest('#pp-trouble-btn');
  btn.disabled = true;
  btn.textContent = 'Loading...';
  const run = ++checkoutRun;
  $('pp-embed').innerHTML = '';
  mountCardForm(run, true);
});

// Replaces the whole booking screen with one short message (or brings it back when text is null).
function showDone(text, title) {
  const dialog = document.querySelector('.pp-checkout-dialog');
  dialog.classList.toggle('is-done', text !== null);
  $('pp-done').hidden = text === null;
  if (text !== null) {
    $('pp-done-text').textContent = text;
    if (title) $('pp-checkout-title').textContent = title;
  }
}

let finishing = false;
// Once a seat is saved, the player goes straight to their schedule (no refresh needed).
let afterJoin = false;
function goToSchedule() { (window.top || window).location.href = 'profile.html#me-schedule'; }

async function finishJoin(configId, run, setupIntentId) {
  if (finishing || (run !== undefined && run !== checkoutRun)) return;
  finishing = true;
  showDone('One moment, saving your seat...', 'Saving your seat');
  $('pp-done-close').hidden = true;
  try {
    let status = null;
    for (let i = 0; i < 10 && !status; i++) {
      const r = await api('complete', { configId, setupIntentId, consent: true, adult: true, name: profile.name, token: profile.token, seats: joinSeats, tz: TZ });
      if (r._status === 202) { await new Promise((ok) => setTimeout(ok, 1500)); continue; }
      status = r;
    }
    if (!status) throw new Error('Your card was saved but we could not confirm your seat yet. Refresh in a moment, or message Ash.');
    applyStatus(status);
    $('pp-embed').innerHTML = '';
    $('pp-consent').hidden = true;
    showDone('Your card is saved and your seat is confirmed. Taking you to your schedule...', "You're all set!");
    afterJoin = true;
    $('pp-done-close').textContent = 'See my schedule';
    $('pp-done-close').hidden = false;
    setTimeout(goToSchedule, 2200);
  } catch (err) {
    showDone(err.message, 'Something went wrong');
    $('pp-done-close').textContent = 'Close';
    $('pp-done-close').hidden = false;
  } finally {
    finishing = false;
  }
}

$('pp-checkout-go').addEventListener('click', () => { markJoined(); });
$('pp-paid-done').addEventListener('click', closeModals);
$('pp-done-close').addEventListener('click', () => { if (afterJoin) goToSchedule(); else closeModals(); });
$('pp-leave-btn').addEventListener('click', () => ask('Leave ' + TEST_GAME.title + '?', "You won't be charged again and your seat opens up for someone else.", async () => {
  if (realControls()) {
    try { await api('leave'); } catch (err) { toast(err.message); return; }
    try { applyStatus(await api('status')); return; } catch (err) { /* fall through to the simple view */ }
  }
  view = 'left';
  skippedIdx = new Set();
  serverState = null;
  renderAll();
}));
$('pp-confirm-yes').addEventListener('click', () => { const fn = onConfirm; onConfirm = null; closeModals(); if (fn) fn(); });

if (hasGame && query.get("back")) {
  const back = query.get("back");
  const backLink = $("pp-back");
  backLink.href = back.endsWith("/") || back.endsWith("index.html") ? back + "#campaigns" : back;
  backLink.textContent = back.includes("/blog/") ? "← Back to the campaign" : "← Back to campaigns";
}
document.querySelector(".pp-previewbar").hidden = !preview;
if (!preview && !hasGame) { $("pp-game-card").hidden = true; $("pp-nogames").hidden = false; }
// On a game page the profile box is not shown: players build their character after Session Zero,
// and the profile lives under Member > My profile (this same page opened without a game).
if (hasGame) {
  $('pp-profile-card').hidden = true;
  document.querySelector('.pp-grid').classList.add('pp-solo');
}
renderProfile();
renderAll();
loadPublicTable();
if (query.get('review') === '1') Promise.race([authReady, new Promise((ok) => setTimeout(ok, 3000))]).then(openDmProfile);

// Coming back from Whop after saving a card: finish booking the seat.
(async function returnFromWhop() {
  const intentId = query.get('setup_intent_id');
  if (!realGame || !intentId || query.get('checkout_status') === 'failed') return;
  await authReady;
  if (!me) return;
  $('pp-consent').hidden = true;
  $('pp-embed').innerHTML = '';
  openModal('pp-checkout');
  await finishJoin(null, undefined, intentId);
  // Tidy the address bar so a refresh does not try to save the same card twice.
  const clean = new URLSearchParams(window.location.search);
  ['setup_intent_id', 'payment_method_id', 'checkout_status', 'status', 'state_id', 'saved'].forEach((k) => clean.delete(k));
  history.replaceState(null, '', window.location.pathname + (clean.toString() ? '?' + clean.toString() : ''));
})();
