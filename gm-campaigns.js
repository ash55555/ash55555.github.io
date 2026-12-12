// The "Current Campaigns" section of a Game Master's profile page (gm.html): one card for every
// campaign that Game Master has published, with its sessions shown on the visitor's own clock.
// The cards are drawn exactly like the ones on Ash's own page (dynamic-campaigns.js), so every
// Game Master's profile looks the same: banner, tone line, one chip per open group, the story
// link and the price at the bottom. Once the Game Master's payout account is approved a session
// can be joined like any other; until then its chip says "Opening soon".
(function () {
  var WORKER = 'https://ash-tabletop-announcements.ash-tabletop.workers.dev';
  var slug = (document.body.getAttribute('data-gm-slug') || '').toLowerCase();
  var section = document.getElementById('campaigns');
  var grid = document.getElementById('gm-campaign-grid');
  if (!slug || !section || !grid) return;
  var online = {};

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function openDateLong(ymd) {
    var p = ymd.split('-').map(Number);
    return new Date(p[0], p[1] - 1, p[2]).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
  }
  function opensLater(c) {
    return c.openMode === 'date' && c.openAt && new Date(c.openAt + 'T00:00:00Z').getTime() > Date.now();
  }
  function freqLabel(freq) {
    if (freq === 'biweekly') return 'Every other week, shown in your time zone';
    if (freq === 'once') return 'One-shot, shown in your time zone';
    return 'Weekly session, shown in your time zone';
  }
  function money(n) { return '$' + (n % 1 === 0 ? n : n.toFixed(2)); }

  // A table that opens on a later date: its first real session on or after that date, so the
  // chip never shows a session that will not happen. Same rules as nextOccurrenceUTC in script.js.
  function firstFrom(s, ymd) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || '');
    if (!m || s.freq === 'once') return null;
    var from = Date.UTC(+m[1], +m[2] - 1, +m[3]);
    var minute = s.minute || 0;
    var a = s.freq === 'biweekly' && s.anchor ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.anchor) : null;
    var anchorTs = a ? Date.UTC(+a[1], +a[2] - 1, +a[3], s.hour, minute) : null;
    for (var i = 0; i < 16; i++) {
      var c = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + i, s.hour, minute));
      if (c.getUTCDay() !== s.day || c.getTime() < from) continue;
      if (anchorTs == null) return c;
      var days = Math.round((c.getTime() - anchorTs) / 86400000);
      if (((days % 14) + 14) % 14 === 0) return c;
    }
    return null;
  }

  function sessionChip(s, c, id) {
    var later = opensLater(c);
    var next = later ? firstFrom(s, c.openAt) : null;
    if (!next && typeof nextOccurrenceUTC === 'function') next = nextOccurrenceUTC(s.day, s.hour, s.minute || 0, 0, s.freq, s.anchor);
    if (s.freq === 'once' && !next) return null; // this one-shot has already happened
    // As on Ash's page, a group that is paused only shows when it is the campaign's main one.
    if (s.enabled === false && id !== 'default') return null;
    var key = id === 'default' ? c.slug : c.slug + '::' + id;
    var filled = (s.filled || 0) + (online[key] || 0);
    var left = Math.max(0, (s.max || 0) - filled);
    var canJoin = !!c.bookable && s.enabled !== false && left > 0;

    var chip = el('button', 'session-chip');
    chip.type = 'button';
    chip.disabled = !canJoin;
    chip.dataset.campaign = c.slug;
    chip.dataset.slot = id === 'default' ? '' : id;
    chip.innerHTML = '<svg class="icon icon-sm"><use href="#icon-clock"/></svg><span class="session-text"><span class="session-main"></span><span class="session-sub"></span><span class="session-seats"></span></span><span class="session-chip-cta"></span>';
    var text = chip.querySelector('.session-text');
    if (s.group) text.insertBefore(el('span', 'session-group', s.group), text.firstChild);
    chip.querySelector('.session-main').textContent = next && typeof formatLocal === 'function' ? formatLocal(next) : 'Weekly session';
    var sub = chip.querySelector('.session-sub');
    var seats = chip.querySelector('.session-seats');
    var cta = chip.querySelector('.session-chip-cta');

    if (s.enabled === false) {
      sub.textContent = 'Not currently running';
      cta.textContent = 'Paused';
      chip.classList.add('is-full');
      return chip;
    }
    sub.textContent = freqLabel(s.freq);
    if (!c.bookable) {
      // The Game Master's payouts are not set up yet, so nobody can take a seat today.
      seats.textContent = 'Up to ' + s.max + ' players';
      cta.textContent = 'Opening soon';
      return chip;
    }
    seats.textContent = left > 0 ? left + (left === 1 ? ' seat' : ' seats') + ' left (' + filled + '/' + s.max + ')' : 'Full (' + filled + '/' + s.max + ')';
    cta.textContent = left > 0 ? 'Join' : 'Full';
    if (left <= 0) chip.classList.add('is-full', 'is-full-hidden'); // a full group is not shown to visitors at all
    if (canJoin) {
      chip.addEventListener('click', function () {
        var params = new URLSearchParams({ campaign: c.slug, slot: id === 'default' ? '' : id, group: s.group || '', day: s.day, hour: s.hour, minute: s.minute || 0, offset: 0, freq: s.freq || 'weekly', anchor: s.anchor || '', embed: '1' });
        if (typeof openJoinPopup === 'function') openJoinPopup('player.html?' + params.toString());
        else window.location.href = 'player.html?' + params.toString();
      });
    }
    if (window.AshJoined) window.AshJoined.mark(chip);
    return chip;
  }

  // Ash's cards fall back to her own picture when a campaign has no banner; a Game Master's
  // fall back to theirs (or the site's token if they have not added one yet).
  var profileReady = window.GmRender && window.GmRender.ready ? window.GmRender.ready : Promise.resolve(null);
  function banner(c) {
    var img = el('img', 'campaign-banner');
    img.loading = 'lazy';
    img.alt = c.title + ' banner art';
    if (c.bannerUrl) img.src = c.bannerUrl;
    else profileReady.then(function (p) { img.src = p && /^data:image\//.test(p.avatar || '') ? p.avatar : 'medie/ash-token.png'; });
    return img;
  }

  function footer(text, opensNote) {
    var f = el('div', 'campaign-footer');
    f.appendChild(el('span', 'price-tag', text));
    if (opensNote) f.appendChild(el('span', 'price-tag cd-opens-note', opensNote));
    return f;
  }

  function storyLink(href) {
    var a = el('a', 'story-link', 'Read the Full Story ');
    a.href = href;
    a.insertAdjacentHTML('beforeend', '<svg class="icon icon-sm"><use href="#icon-book"/></svg>');
    return a;
  }

  function card(c) {
    // A game players cannot book yet (the Game Master's payment account for it is not ready) is not shown.
    if (c.bookable === false) return null;
    var href = 'blog/campaign.html?slug=' + encodeURIComponent(c.slug);
    var art = el('article', 'campaign-card');
    art.dataset.href = href;
    art.appendChild(banner(c));
    var body = el('div', 'campaign-body');
    body.appendChild(el('h3', null, c.title));
    var tone = el('p', 'campaign-tone');
    tone.innerHTML = '<svg class="icon icon-sm"><use href="#icon-dice"/></svg> ';
    tone.appendChild(document.createTextNode(c.eyebrow || ''));
    body.appendChild(tone);
    var price = c.price > 0 ? c.price : 10;
    var opens = opensLater(c) ? 'Opens ' + openDateLong(c.openAt) : '';

    if (c.type === 'pbp') {
      // No schedule at all: text-based and asynchronous. One flat payment joins, instead
      // of picking a session.
      var joinBtn = el('button', 'btn btn-small', c.bookable ? 'Join Play-by-Post' : 'Opening soon');
      joinBtn.type = 'button';
      joinBtn.id = 'pbp-join-' + c.slug;
      joinBtn.disabled = !c.bookable;
      body.appendChild(joinBtn);
      var statusP = el('p', 'slot-status');
      statusP.id = 'pbp-status-' + c.slug;
      body.appendChild(statusP);
      body.appendChild(storyLink(href));
      body.appendChild(footer(money(price) + ' USD, paid once', opens));
      art.appendChild(body);
      // joinBtn/statusP aren't in the document yet at this point (art isn't appended
      // until the caller does grid.appendChild below), so wireJoin takes the elements
      // directly rather than ids: document.getElementById would find nothing here.
      if (c.bookable && window.AshPbp) window.AshPbp.wireJoin(c.slug, joinBtn, statusP);
    } else {
      var list = el('div', 'session-list');
      Object.keys(c.slots || {}).forEach(function (id) { var chip = sessionChip(c.slots[id], c, id); if (chip) list.appendChild(chip); });
      // No time slots at all (or only one-shots that already ran): nothing a visitor could join, so no card.
      if (!list.children.length) return null;
      body.appendChild(list);
      body.appendChild(storyLink(href));
      body.appendChild(footer(money(price) + ' USD / session', opens));
      art.appendChild(body);
    }
    art.addEventListener('click', function (e) {
      if (e.target.closest('a, button')) return;
      window.location.href = href;
    });
    return art;
  }

  function note(text) {
    var p = el('p', 'section-sub', text);
    p.style.gridColumn = '1 / -1';
    p.style.textAlign = 'center';
    grid.appendChild(p);
  }

  var seats = fetch(WORKER + '/pay/seats').then(function (r) { return r.ok ? r.json() : null; }).then(function (d) { online = (d && d.seats) || {}; }).catch(function () {});
  var list = fetch(WORKER + '/content/public-list?gm=' + encodeURIComponent(slug)).then(function (r) { if (!r.ok) throw new Error('no list'); return r.json(); });
  Promise.all([list, seats]).then(function (res) {
    var cs = (res[0] && res[0].campaigns) || [];
    var shown = 0;
    cs.forEach(function (c) { var a = card(c); if (a) { grid.appendChild(a); shown++; } });
    if (!shown) note('No campaigns are open right now. Check back soon!');
  }).catch(function () { note('The campaigns could not be loaded right now. Please refresh the page in a moment.'); });
})();
