// The "Current Campaigns" section of a Game Master's profile page (gm.html): one card for every
// campaign that Game Master has published, with its sessions shown on the visitor's own clock.
// The section stays hidden until there is at least one. Once the Game Master's payout account is
// approved a session can be joined like any other; until then it shows "Opening soon".
(function () {
  var WORKER = 'https://ash-tabletop-announcements.ash-tabletop.workers.dev';
  var DOT = String.fromCharCode(183);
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
    return 'Weekly, shown in your time zone';
  }

  function sessionChip(s, c, id) {
    var next = typeof nextOccurrenceUTC === 'function' ? nextOccurrenceUTC(s.day, s.hour, s.minute || 0, 0, s.freq, s.anchor) : null;
    if (s.freq === 'once' && !next) return null; // this one-shot has already happened
    var key = id === 'default' ? c.slug : c.slug + '::' + id;
    var left = Math.max(0, (s.max || 0) - (online[key] || 0));
    var later = opensLater(c);
    // A table that opens later can still be reserved now; only payouts-not-ready, paused
    // or full actually block the seat.
    var canJoin = !!c.bookable && s.enabled !== false && left > 0;
    var chip = el('button', 'session-chip');
    chip.type = 'button';
    chip.disabled = !canJoin;
    var cta = !c.bookable ? 'Opening soon' : s.enabled === false ? 'Paused' : left <= 0 ? 'Full' : later ? 'Reserve seat' : 'Join';
    chip.innerHTML = '<svg class="icon icon-sm"><use href="#icon-clock"/></svg><span class="session-text"><span class="session-main"></span><span class="session-sub"></span><span class="session-seats"></span></span><span class="session-chip-cta"></span>';
    var main = later ? 'Opens ' + openDateLong(c.openAt) : next && typeof formatLocal === 'function' ? formatLocal(next) : 'Weekly session';
    chip.querySelector('.session-main').textContent = main;
    chip.querySelector('.session-sub').textContent = (s.group ? s.group + ' ' + DOT + ' ' : '') + (s.enabled === false ? 'Not running right now' : freqLabel(s.freq));
    chip.querySelector('.session-seats').textContent = c.bookable ? (left > 0 ? left + (left === 1 ? ' seat left' : ' seats left') + ' (' + (s.max - left) + '/' + s.max + ')' : 'Full') : 'Up to ' + s.max + ' players';
    chip.querySelector('.session-chip-cta').textContent = cta;
    // A full group is not shown to visitors at all.
    if (c.bookable && s.enabled !== false && left <= 0) chip.classList.add('is-full-hidden');
    if (canJoin) {
      chip.addEventListener('click', function () {
        var params = new URLSearchParams({ campaign: c.slug, slot: id === 'default' ? '' : id, group: s.group || '', day: s.day, hour: s.hour, minute: s.minute || 0, offset: 0, freq: s.freq || 'weekly', anchor: s.anchor || '', embed: '1' });
        if (typeof openJoinPopup === 'function') openJoinPopup('player.html?' + params.toString());
        else window.location.href = 'player.html?' + params.toString();
      });
    }
    return chip;
  }

  function card(c) {
    var href = 'blog/campaign.html?slug=' + encodeURIComponent(c.slug);
    var art = el('article', 'campaign-card');
    art.dataset.href = href;
    if (c.bannerUrl) {
      var img = el('img', 'campaign-banner');
      img.loading = 'lazy';
      img.alt = c.title + ' banner art';
      img.src = c.bannerUrl;
      art.appendChild(img);
    }
    var body = el('div', 'campaign-body');
    body.appendChild(el('h3', null, c.title));
    if (c.eyebrow) body.appendChild(el('p', 'campaign-tone', c.eyebrow));
    if (c.hook) body.appendChild(el('p', 'campaign-hook', c.hook));
    var price = c.price > 0 ? c.price : 10;
    if (c.type === 'pbp') {
      // No schedule at all: text-based and asynchronous. One flat payment joins, instead
      // of picking a session.
      var btnId = 'pbp-join-' + c.slug, statusId = 'pbp-status-' + c.slug;
      var joinBtn = el('button', 'btn btn-small', c.bookable ? 'Join this story' : 'Opening soon');
      joinBtn.type = 'button';
      joinBtn.id = btnId;
      joinBtn.disabled = !c.bookable;
      body.appendChild(joinBtn);
      var statusP = el('p', 'slot-status');
      statusP.id = statusId;
      body.appendChild(statusP);
      var more = el('a', 'story-link', 'Read the Full Story');
      more.href = href;
      body.appendChild(more);
      var priceStr = '$' + (price % 1 === 0 ? price : price.toFixed(2)) + ' USD, paid once';
      body.appendChild(el('p', 'campaign-note', c.bookable ? priceStr + ' to join. Play whenever you can, no scheduled sessions.' : 'Chat with the Game Master below to ask about joining.'));
      art.appendChild(body);
      // joinBtn/statusP aren't in the document yet at this point (art isn't appended
      // until the caller does grid.appendChild below), so wireJoin takes the elements
      // directly rather than ids — document.getElementById would find nothing here.
      if (c.bookable && window.AshPbp) window.AshPbp.wireJoin(c.slug, joinBtn, statusP);
      art.addEventListener('click', function (e) {
        if (e.target.closest('a, button')) return;
        window.location.href = href;
      });
      return art;
    }
    var list = el('div', 'session-list');
    Object.keys(c.slots || {}).forEach(function (id) { var chip = sessionChip(c.slots[id], c, id); if (chip) list.appendChild(chip); });
    // No time slots at all (or only one-shots that already ran): nothing a visitor could join, so no card.
    if (!list.children.length) return null;
    body.appendChild(list);
    var more = el('a', 'story-link', 'Read the Full Story');
    more.href = href;
    body.appendChild(more);
    var priceStr = '$' + (price % 1 === 0 ? price : price.toFixed(2)) + ' USD per session';
    body.appendChild(el('p', 'campaign-note', opensLater(c) ? 'Opens ' + openDateLong(c.openAt) + '. Reserve a seat above now — ' + priceStr + ' once sessions begin.'
      : c.bookable ? 'Pick a session above to take a seat. ' + priceStr + ', and you can skip up to an hour before.'
      : 'Seats at this table open soon. Chat with the Game Master below to ask about availability.'));
    art.appendChild(body);
    art.addEventListener('click', function (e) {
      if (e.target.closest('a, button')) return;
      window.location.href = href;
    });
    return art;
  }

  var seats = fetch(WORKER + '/pay/seats').then(function (r) { return r.ok ? r.json() : null; }).then(function (d) { online = (d && d.seats) || {}; }).catch(function () {});
  var list = fetch(WORKER + '/content/public-list?gm=' + encodeURIComponent(slug)).then(function (r) { return r.ok ? r.json() : null; });
  Promise.all([list, seats]).then(function (res) {
    var cs = (res[0] && res[0].campaigns) || [];
    var shown = 0;
    cs.forEach(function (c) { var a = card(c); if (a) { grid.appendChild(a); shown++; } });
    if (shown) section.hidden = false;
  }).catch(function () { /* the page simply has no campaigns section */ });
})();
