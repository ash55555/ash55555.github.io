// Fills a campaign blog page with its live, editable content (title, hook, story
// sections, banner picture) from the Worker. If the fetch fails for any reason
// (offline, a hiccup), the page just keeps showing the text already baked into
// its HTML, so a visitor never sees a blank or broken page.
(function () {
  var slug = document.body.getAttribute('data-campaign-slug');
  if (!slug) return;
  var WORKER = 'https://ash-tabletop-announcements.ash-tabletop.workers.dev';

  function freqLabel(freq) {
    if (freq === 'biweekly') return 'Every other week, shown in your time zone';
    if (freq === 'once') return 'One-shot, shown in your time zone';
    return 'Weekly, shown in your time zone';
  }

  // ledeFirst: bold-and-larger opening line (the intro section's style).
  // italicLast: the closing flourish line at the end (the "why this table"
  // section always signs off with one), matching how these pages have always read.
  function paragraphs(container, text, ledeFirst, italicLast) {
    if (!container || !text) return;
    container.innerHTML = '';
    var paras = text.split(/\n\s*\n/);
    paras.forEach(function (para, i) {
      var p = document.createElement('p');
      if (ledeFirst && i === 0) p.className = 'lede';
      if (italicLast && i === paras.length - 1 && paras.length > 1) {
        var em = document.createElement('em');
        em.textContent = para.trim();
        p.appendChild(em);
      } else {
        p.textContent = para.trim();
      }
      container.appendChild(p);
    });
  }
  function setMeta(selector, value) {
    if (!value) return;
    var el = document.querySelector(selector);
    if (el) el.setAttribute('content', value);
  }

  // A campaign without a hand-made theme (anything added after the first five) gets its page colors
  // from its own banner picture, the same way the original themes were chosen.
  var needsTheme = document.body.className.indexOf('theme-') === -1 && !!window.AshCampaignColors;
  if (needsTheme) {
    try {
      var cached = JSON.parse(localStorage.getItem('ash-campaign-colors-v1') || '{}')[slug];
      if (cached && typeof cached.hue === 'number') window.AshCampaignColors.applyPageTheme(cached.hue);
    } catch (e) { /* no cached color yet */ }
  }

  // A campaign made by another Game Master: Ash's Discord, email form and join button are not theirs, so this page
  // shows their own sessions and sends people to that Game Master's page to read about them and message them.
  function gmMode(d) {
    var profile = '../gm.html?slug=' + encodeURIComponent(d.gm);
    var back = document.querySelector('.back-link');
    if (back) {
      back.href = profile;
      var last = back.lastChild;
      if (last && last.nodeType === 3) last.textContent = '\n  Back to the Game Master\n';
    }
    var nav = document.querySelector('.nav-links');
    if (nav) {
      Array.prototype.slice.call(nav.children).forEach(function (child) {
        if (!child.classList.contains('nav-auth')) child.remove();
      });
      var link = document.createElement('a');
      link.className = 'nav-cta';
      link.href = profile;
      link.textContent = 'Meet the Game Master';
      var auth = nav.querySelector('.nav-auth');
      if (auth) nav.insertBefore(link, auth); else nav.appendChild(link);
    }
    var soon = 'Check back soon, or message the Game Master directly.';
    [['cc-world', d.world], ['cc-stakes', d.stakes], ['cc-audience', d.audience]].forEach(function (x) {
      var box = document.getElementById(x[0]);
      if (box && !x[1]) { box.innerHTML = ''; var p = document.createElement('p'); p.textContent = soon; box.appendChild(p); }
    });
    var hk = document.getElementById('cc-hook');
    if (hk && !d.hook) hk.textContent = 'Details are on their way. Message the Game Master to hear more.';

    if (d.type === 'pbp') { applyPbpUi(d); return; }

    var opensLater = d.openMode === 'date' && d.openAt && new Date(d.openAt + 'T00:00:00Z').getTime() > Date.now();

    // the sessions, on the visitor's own clock. A table that opens later still shows its
    // sessions, with the open date up front instead of a session time that would otherwise
    // look like it's happening this week \u2014 seats can still be reserved for it right now.
    var list = document.querySelector('.article-schedule .session-list');
    if (list) {
      list.innerHTML = '';
      var ids = Object.keys(d.slots || {});
      if (!ids.length) { var none = document.createElement('p'); none.textContent = 'The schedule is not set yet.'; list.appendChild(none); }
      ids.forEach(function (id) {
        var s = d.slots[id];
        var next = typeof nextOccurrenceUTC === 'function' ? nextOccurrenceUTC(s.day, s.hour, s.minute || 0, 0, s.freq, s.anchor) : null;
        if (s.freq === 'once' && !next) return; // this one-shot has already happened; nothing to show
        var chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'session-chip';
        chip.disabled = true;
        chip.dataset.id = id;
        chip.dataset.freq = s.freq || 'weekly';
        chip.dataset.state = s.enabled === false ? 'paused' : 'open';
        chip.dataset.max = s.max;
        var when =opensLater ? 'Opens ' + openDateLong(d.openAt) : (next && typeof formatLocal === 'function') ? formatLocal(next) : 'Weekly session';
        chip.innerHTML = '<svg class="icon icon-sm"><use href="#icon-clock"/></svg><span class="session-text"><span class="session-main"></span><span class="session-sub"></span><span class="session-seats"></span></span><span class="session-chip-cta">Opening soon</span>';
        chip.querySelector('.session-main').textContent = when;
        chip.querySelector('.session-sub').textContent = (s.group ? s.group + ' \u00B7 ' : '') + (s.enabled === false ? 'Not running right now' : freqLabel(s.freq));
        chip.querySelector('.session-seats').textContent = 'Up to ' + s.max + ' players';
        list.appendChild(chip);
      });
      if (!list.children.length) { var ended = document.createElement('p'); ended.textContent = 'This table has no upcoming sessions right now.'; list.appendChild(ended); }
    }

    // No extra box under the booking card: the card already links to the Game Master and has a
    // "Questions first? Message ..." button, exactly like Ash's own campaign pages.
    document.querySelectorAll('.js-email-trigger').forEach(function (b) { b.remove(); });
    if (d.bookable) openSeats(d, opensLater);
  }

  // A Game Master's picture, or their stand-in if they have none or it fails to load: Ash's token
  // for Ash, the dice for everyone else. Never an empty circle.
  function setGmPicture(img, src, slug) {
    var fallback = slug === 'ash' ? '/medie/ash-token.png' : '/medie/d20-icon.png';
    img.onerror = function () { img.onerror = null; img.src = fallback; };
    img.src = src || fallback;
  }

  // The owning Game Master's name, picture and star rating (Ash for her own campaigns), from the
  // same numbers the homepage's "Meet the game masters" row already shows, so the small sidebar
  // card here never disagrees with what a visitor just saw there.
  function loadGmIdentity(d) {
    var slug = d.gm || 'ash';
    return fetch(WORKER + '/home/public').then(function (r) { return r.ok ? r.json() : null; }).then(function (res) {
      var gm = (res && res.gms || []).filter(function (g) { return g.slug === slug; })[0];
      if (!gm) return null;
      var nameEl = document.getElementById('gm-card-name');
      if (nameEl) nameEl.textContent = gm.name;
      var avatarEl = document.getElementById('gm-card-avatar');
      if (avatarEl) { setGmPicture(avatarEl, gm.avatar, slug); avatarEl.alt = gm.name; }
      var ratingEl = document.getElementById('gm-card-rating');
      if (ratingEl) {
        ratingEl.innerHTML = '';
        if (gm.rating) {
          ratingEl.title = gm.rating.toFixed(1) + ' stars from ' + gm.reviews + (gm.reviews === 1 ? ' review' : ' reviews');
          ratingEl.appendChild(el('span', 'gmc-star', '★'));
          ratingEl.appendChild(el('strong', null, gm.rating.toFixed(1)));
          ratingEl.appendChild(el('span', null, '(' + gm.reviews + ')'));
        } else {
          ratingEl.appendChild(el('span', 'gm-card-new', 'New GM'));
        }
      }
      return gm;
    }).catch(function () { return null; });
  }

  // The marquee of player reviews, scoped to whichever Game Master owns this campaign (not
  // always Ash), plus the tag counts it hands back so the card can show what this Game
  // Master is actually, specifically rated highly for -- never a guess, only what players said.
  function loadReviewsAndTags(d) {
    var section = document.getElementById('reviews');
    var mount = document.getElementById('reviews-marquee-mount');
    var slug = d.gm || 'ash';
    var url = WORKER + '/review/public' + (slug !== 'ash' ? '?gm=' + encodeURIComponent(slug) : '');
    return fetch(url).then(function (r) { return r.ok ? r.json() : null; }).then(function (res) {
      var reviews = (res && res.reviews) || [];
      if (reviews.length && section && mount) {
        var track = document.createElement('div');
        track.className = 'reviews-track';
        mount.appendChild(track);
        reviews.forEach(function (r) { track.appendChild(buildPlayerReviewCard(r)); });
        track.querySelectorAll('.review-quote').forEach(clampReviewQuote);
        track.addEventListener('click', function (e) {
          var btn = e.target.closest('.review-more');
          if (!btn) return;
          var quote = btn.closest('.review-quote');
          drawReviewQuote(quote, !quote.classList.contains('is-open'));
        });
        renderReviewsSummary(track);
        setupReviewsMarquee(track);
        section.hidden = false;
      }
      return reviews;
    }).catch(function () { return []; });
  }

  // The GM's own profile (bio, tagline, pronouns, socials, languages...) plus the numbers the
  // Worker works out for them from real games and messages (time on the site, sessions run,
  // response rate and time). Fills the "About me" column and hands both on to the card.
  function loadGmBio(d) {
    var slug = d.gm || 'ash';
    return fetch(WORKER + '/gm/public?slug=' + encodeURIComponent(slug)).then(function (r) { return r.ok ? r.json() : null; }).then(function (res) {
      var profile = (res && res.profile) || {};
      var stats = (res && res.stats) || {};
      renderAboutColumn(profile, slug);
      return { profile: profile, stats: stats };
    }).catch(function () {
      renderAboutColumn({}, slug);
      return { profile: {}, stats: {} };
    });
  }

  function renderAboutColumn(profile, slug) {
    var bioEl = document.getElementById('gm-about-text');
    if (bioEl) bioEl.textContent = profile.bio || 'This Game Master is still setting up their profile. Check back soon.';
    var taglineEl = document.getElementById('gm-about-tagline');
    if (taglineEl) {
      taglineEl.textContent = profile.tagline || '';
      taglineEl.hidden = !profile.tagline;
    }
    var C = window.GmCatalog;
    var qualEl = document.getElementById('gm-about-qualities');
    if (qualEl && C && profile.qualities && profile.qualities.length) {
      qualEl.innerHTML = '';
      qualEl.appendChild(el('p', 'gm-about-sub', 'What my table is like'));
      var row = el('div', 'gm-about-chips');
      profile.qualities.forEach(function (id) {
        var q = C.quality(id);
        if (q) row.appendChild(el('span', null, q.emoji + ' ' + q.label.replace(/\.$/, '')));
      });
      qualEl.appendChild(row);
      qualEl.hidden = false;
    }
    var playsEl = document.getElementById('gm-about-plays');
    if (playsEl) {
      var systems = profile.systems || [];
      // The first five "tools" in the catalog are really game systems, already covered above.
      var notPlatforms = C ? C.SYSTEMS.concat(C.TOOLS.slice(0, 5)) : [];
      var platforms = (profile.tools || []).filter(function (t) { return notPlatforms.indexOf(t) === -1; })
        .map(function (t) { return t === 'In person' ? 'in person' : t; });
      var line = '';
      if (systems.length) line = 'Runs ' + listText(systems);
      if (platforms.length) line += (line ? ' on ' : 'Plays on ') + listText(platforms);
      playsEl.textContent = line;
      playsEl.hidden = !line;
    }
    var linkEl = document.getElementById('gm-about-link');
    if (linkEl) { linkEl.href = '../gm.html?slug=' + encodeURIComponent(slug); linkEl.hidden = false; }
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function listText(items) {
    if (items.length < 2) return items.join('');
    return items.slice(0, -1).join(', ') + ' and ' + items[items.length - 1];
  }

  var ICON = {
    since: '<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
    sessions: '<path d="M5 21V4"/><path d="M5 4h12l-2.5 4L17 12H5"/>',
    games: '<path d="M4 5.5C4 4.7 4.7 4 5.5 4H12v16H5.5A1.5 1.5 0 0 1 4 18.5z"/><path d="M20 5.5c0-.8-.7-1.5-1.5-1.5H12v16h6.5a1.5 1.5 0 0 0 1.5-1.5z"/>',
    rated: '<circle cx="12" cy="9" r="5.5"/><path d="M8.6 13.4L7.5 21l4.5-2.6 4.5 2.6-1.1-7.6"/>',
    time: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    rate: '<path d="M4 5h16v11H9l-5 4z"/><path d="M9 10.5l2 2 4-4"/>',
    lang: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.4 2.4 3.6 5.2 3.6 8.5s-1.2 6.1-3.6 8.5c-2.4-2.4-3.6-5.2-3.6-8.5S9.6 5.9 12 3.5z"/>',
    diamond: '<path d="M6.5 4h11l3.5 5-9 11L3 9z"/><path d="M3 9h18M12 20L8.5 9 11 4M12 20l3.5-11L13 4"/>',
    chat: '<path d="M4 5h16v11H9l-5 4z"/>',
    follow: '<path d="M6 3.5h12v17l-6-4-6 4z"/><path d="M12 7.5v6M9 10.5h6"/>'
  };
  function icon(name) {
    return '<svg class="gmc-ico" viewBox="0 0 24 24" aria-hidden="true">' + ICON[name] + '</svg>';
  }

  function statRow(list, name, before, strong, after) {
    var li = document.createElement('li');
    li.innerHTML = icon(name);
    var span = el('span', null, before || '');
    if (strong) span.appendChild(el('strong', null, strong));
    if (after) span.appendChild(document.createTextNode(after));
    li.appendChild(span);
    list.appendChild(li);
  }

  // How long they've been here, said the way a visitor reads it: whole years once there are any,
  // otherwise the month they started, so a GM newer than a year never shows a deflating "0 years".
  function sinceText(iso) {
    var t = iso ? new Date(iso) : null;
    if (!t || isNaN(t.getTime())) return null;
    var years = Math.floor((Date.now() - t.getTime()) / (365.25 * 24 * 3600 * 1000));
    if (years >= 1) return ['', String(years), (years === 1 ? ' year' : ' years') + ' on Ash Tabletop'];
    return ['On Ash Tabletop since ', t.toLocaleDateString('en-US', { month: 'short', year: 'numeric' }), ''];
  }

  // Ash's own computer only (localhost with ?preview=1): fills every row the live site can't show
  // yet, so the whole card can be seen before the new numbers are switched on. Never on the real site.
  var PREVIEW = ['localhost', '127.0.0.1'].indexOf(window.location.hostname) !== -1 &&
    new URLSearchParams(window.location.search).get('preview') === '1';

  // The "Meet Your Game Master" card: who they are, what players say, how they run things,
  // and the two things a visitor can do about it (follow them, message them). Every number on it
  // comes from the site itself; the only things a GM types are their name, pronouns, identity tags
  // and links.
  function renderGmCard(gm, reviews, profile, stats, campaigns) {
    var card = document.querySelector('.gm-stats-card');
    var section = document.getElementById('gm-about-section');
    if (!card || !section || (!gm && !profile.name)) return;
    var slug = document.body.getAttribute('data-gm-slug') || 'ash';
    var name = (gm && gm.name) || profile.name || 'Game Master';
    stats = stats || {};
    var identity = (profile.identityTags || []).slice();
    if (PREVIEW) {
      stats = Object.assign({}, stats);
      if (!stats.memberSince) stats.memberSince = '2026-04-10T00:00:00.000Z';
      if (!stats.sessionsHosted) stats.sessionsHosted = 56;
      if (stats.responseRate == null) stats.responseRate = 100;
      if (!stats.responseTime) stats.responseTime = 'Under 1 hour';
      if (!identity.length) identity = ['Published Writer', 'Game Designer'];
    }
    var pronounsEl = document.getElementById('gm-card-pronouns');
    if (pronounsEl && profile.pronouns) { pronounsEl.textContent = profile.pronouns; pronounsEl.hidden = false; }
    var askBtn = document.getElementById('book-ask');
    if (askBtn) {
      askBtn.dataset.slug = slug;
      askBtn.dataset.name = name;
      askBtn.textContent = 'Questions first? Message ' + name;
      askBtn.hidden = false;
    }
    var langs = profile.languages || [];
    if (langs.length === 2) identity.push('Bilingual');
    else if (langs.length > 2) identity.push('Multilingual');

    card.innerHTML = '';
    if (PREVIEW) card.appendChild(el('p', 'gmc-preview', 'Preview with sample numbers. The real ones show once the update is live.'));

    // Head: picture, name, pronouns, rating, Top GM, and Follow on the right.
    var head = el('div', 'gmc-head');
    var img = el('img', 'gmc-avatar');
    setGmPicture(img, (gm && gm.avatar) || profile.avatar, slug);
    img.alt = name;
    head.appendChild(img);
    var id = el('div', 'gmc-id');
    var nameRow = el('div', 'gmc-name');
    nameRow.appendChild(el('h3', null, name));
    if (profile.pronouns) nameRow.appendChild(el('span', 'gmc-pronouns', '(' + profile.pronouns + ')'));
    id.appendChild(nameRow);
    var rating = el('div', 'gmc-rating');
    if (gm && gm.rating) {
      rating.appendChild(el('span', 'gmc-star', '★'));
      rating.appendChild(el('strong', null, gm.rating.toFixed(1)));
      rating.appendChild(el('span', null, '(' + gm.reviews + (gm.reviews === 1 ? ' review' : ' reviews') + ')'));
      if (gm.rating >= 4.8 && gm.reviews >= 10) {
        var badge = el('span', 'gmc-badge');
        badge.title = 'Rated 4.8 or higher across 10 or more player reviews';
        badge.innerHTML = icon('diamond');
        badge.appendChild(document.createTextNode('Top GM'));
        rating.appendChild(badge);
      }
    } else {
      rating.appendChild(el('span', null, 'New Game Master, no reviews yet'));
    }
    id.appendChild(rating);
    head.appendChild(id);
    var followWrap = el('div', 'gmc-follow');
    var followMount = el('span', 'follow-mount');
    followMount.id = 'follow-mount';
    followWrap.appendChild(followMount);
    head.appendChild(followWrap);
    card.appendChild(head);

    if (identity.length) {
      var tags = el('div', 'gmc-tags');
      identity.forEach(function (t) { tags.appendChild(el('span', null, t)); });
      card.appendChild(tags);
    }

    // The facts, one per line with its own icon.
    var list = el('ul', 'gmc-stats');
    var since = sinceText(stats.memberSince);
    if (since) statRow(list, 'since', since[0], since[1], since[2]);
    if (stats.sessionsHosted > 0) statRow(list, 'sessions', '', stats.sessionsHosted.toLocaleString(), stats.sessionsHosted === 1 ? ' session hosted' : ' sessions hosted');
    if (campaigns && campaigns.length) statRow(list, 'games', '', String(campaigns.length), campaigns.length === 1 ? ' game on Ash Tabletop' : ' games on Ash Tabletop');
    var counts = {};
    (reviews || []).forEach(function (r) { (r.tags || []).forEach(function (t) { counts[t] = (counts[t] || 0) + 1; }); });
    var top = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; }).slice(0, 3);
    if (top.length) statRow(list, 'rated', 'Highly rated for: ', top.join(', '), '');
    if (stats.responseTime) statRow(list, 'time', 'Average response time: ', stats.responseTime, '');
    if (stats.responseRate != null) statRow(list, 'rate', 'Response rate: ', stats.responseRate + '%', '');
    if (langs.length) statRow(list, 'lang', 'Plays in ', listText(langs), '');
    if (list.children.length) card.appendChild(list);

    // Foot: their links on the left, Message on the right.
    var foot = el('div', 'gmc-foot');
    var C = window.GmCatalog;
    var socials = profile.socials || {};
    if (C) {
      var links = C.SOCIALS.filter(function (s) { return socials[s.id]; });
      if (links.length) {
        var row = el('div', 'gmc-socials');
        links.forEach(function (s) {
          var a = el('a');
          a.href = socials[s.id];
          a.target = '_blank';
          a.rel = 'noopener noreferrer nofollow';
          a.title = s.label;
          a.setAttribute('aria-label', s.label);
          a.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + C.ICONS[s.id] + '</svg>';
          row.appendChild(a);
        });
        foot.appendChild(row);
      }
    }
    var msg = el('button', 'btn btn-primary js-message-gm gmc-message');
    msg.type = 'button';
    msg.dataset.slug = slug;
    msg.dataset.name = name;
    msg.innerHTML = icon('chat');
    msg.appendChild(document.createTextNode('Message ' + name));
    foot.appendChild(msg);
    card.appendChild(foot);

    section.hidden = false;
    if (window.FollowUI) window.FollowUI.init();
    var followBtn = followMount.querySelector('.follow-btn');
    if (followBtn) followBtn.insertAdjacentHTML('afterbegin', icon('follow'));
  }

  function moreGamesCard(c) {
    var href = 'campaign.html?slug=' + encodeURIComponent(c.slug);
    var art = document.createElement('article');
    art.className = 'campaign-card';
    if (c.bannerUrl) {
      var img = document.createElement('img');
      img.className = 'campaign-banner';
      img.loading = 'lazy';
      img.alt = c.title + ' banner art';
      img.src = c.bannerUrl;
      art.appendChild(img);
    }
    var body = document.createElement('div');
    body.className = 'campaign-body';
    var h3 = document.createElement('h3'); h3.textContent = c.title; body.appendChild(h3);
    if (c.eyebrow) { var tone = document.createElement('p'); tone.className = 'campaign-tone'; tone.textContent = c.eyebrow; body.appendChild(tone); }
    if (c.hook) { var hook = document.createElement('p'); hook.className = 'campaign-hook'; hook.textContent = c.hook; body.appendChild(hook); }
    var more = document.createElement('a'); more.className = 'story-link'; more.textContent = 'Read the Full Story'; more.href = href; body.appendChild(more);
    art.appendChild(body);
    art.addEventListener('click', function (e) { if (e.target.closest('a, button')) return; window.location.href = href; });
    return art;
  }

  // Other games worth a look, so a visitor who decides this one isn't for them still has
  // somewhere to go instead of just leaving. Hands back the GM's whole list for the card's count.
  function renderMoreGames(d) {
    var grid = document.getElementById('more-games-grid');
    var section = document.getElementById('more-games-section');
    var slug = d.gm || 'ash';
    // Ash's session times are not in this list, so they are read once to leave out a game with none.
    if (!d.gm) {
      window.AshSchedule = window.AshSchedule || fetch(WORKER + '/content/public-list?schedule=ash')
        .then(function (r) { if (!r.ok) throw new Error('schedule ' + r.status); return r.json(); })
        .then(function (dd) { return (dd && dd.campaigns) || {}; });
    }
    var ashSlots = d.gm ? Promise.resolve(null) : window.AshSchedule.catch(function () { return null; });
    var listed = fetch(WORKER + '/content/public-list?gm=' + encodeURIComponent(slug)).then(function (r) { return r.ok ? r.json() : null; });
    return Promise.all([listed, ashSlots]).then(function (got) {
      var res = got[0], fb = got[1];
      var all = (res && res.campaigns) || [];
      // Only games a visitor could actually join: bookable, and (apart from play-by-post) with at least one session time.
      var list = all.filter(function (c) {
        if (c.slug === d.slug || c.bookable === false) return false;
        if (c.type === 'pbp') return true;
        if (c.slots) return Object.keys(c.slots).length > 0;
        return !fb || !!(fb[c.slug] && fb[c.slug].slots);
      });
      if (list.length && grid && section) {
        list.forEach(function (c) { grid.appendChild(moreGamesCard(c)); });
        section.hidden = false;
      }
      return all;
    }).catch(function () { return []; });
  }

  // ===== The booking card in the side column =====
  // Price, what kind of game it is and how often it runs, how long sessions and the whole story
  // last, who it's for, seats, and who runs it: everything a player weighs before joining, in one
  // place. Seat numbers come from the session buttons below it (campaigns-data.js for Ash's tables,
  // openSeats() for other Game Masters'), so the card and the buttons can never disagree.
  var bookData = null;
  var BOOK_ICON = {
    repeat: '<path d="M4 11.5A7.5 7.5 0 0 1 17 6.4L19.5 9"/><path d="M19.5 4.5V9H15"/><path d="M20 12.5A7.5 7.5 0 0 1 7 17.6L4.5 15"/><path d="M4.5 19.5V15H9"/>',
    one: '<path d="M12 3.5l2.5 5.3 5.8.7-4.3 4 1.1 5.7L12 16.4l-5.1 2.8 1.1-5.7-4.3-4 5.8-.7z"/>',
    pen: '<path d="M4 20h4.5L19.5 9 15 4.5 4 15.5z"/><path d="M13 6.5l4.5 4.5"/>',
    timer: '<circle cx="12" cy="13.5" r="7.5"/><path d="M12 9.5v4l2.5 1.5M9.5 2.5h5"/>',
    hourglass: '<path d="M6.5 3h11M6.5 21h11"/><path d="M7.5 3c0 4.5 4.5 6 4.5 9s-4.5 4.5-4.5 9M16.5 3c0 4.5-4.5 6-4.5 9s4.5 4.5 4.5 9"/>',
    level: '<path d="M4.5 20v-5M9.5 20v-8.5M14.5 20V8M19.5 20V4"/>',
    seats: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.6-3.6 3.2-5.5 6.5-5.5s5.9 1.9 6.5 5.5"/><path d="M16 4.8a3.5 3.5 0 0 1 0 6.4M18.5 14.8c1.7.8 2.7 2.5 3 5.2"/>',
    gift: '<rect x="3.5" y="8.5" width="17" height="12" rx="1.5"/><path d="M3.5 12.5h17M12 8.5v12"/><path d="M12 8.5C10.5 5 6.5 4.5 6.5 7s5.5 1.5 5.5 1.5 5.5 1 5.5-1.5-4-2-5.5 1.5z"/>'
  };

  function money(n) { return '$' + (n % 1 === 0 ? n : n.toFixed(2)); }

  function bookRow(list, name, before, strong, after) {
    var li = document.createElement('li');
    li.innerHTML = '<svg class="gmc-ico" viewBox="0 0 24 24" aria-hidden="true">' + (BOOK_ICON[name] || ICON[name]) + '</svg>';
    var span = el('span', null, before || '');
    if (strong) span.appendChild(el('strong', null, strong));
    if (after) span.appendChild(document.createTextNode(after));
    li.appendChild(span);
    list.appendChild(li);
  }

  function rangeText(lo, hi) {
    if (lo && hi) return lo === hi ? String(lo) : lo + ' to ' + hi;
    return String(lo || hi);
  }

  // What the session buttons currently say, added up. Only groups with a free seat count as
  // "groups to pick from" (a full group is hidden from visitors on Ash's pages anyway), and the
  // seat numbers are theirs alone, so the card only ever describes what a visitor can actually join.
  function sessionSummary() {
    var s = { groups: 0, open: 0, full: 0, paused: 0, filled: 0, max: 0, known: true, capKnown: true, freq: null, first: null };
    document.querySelectorAll('.article-schedule .session-chip').forEach(function (c) {
      var st = c.dataset.state;
      if (st === 'ended') return;
      if (st === 'paused') { s.paused++; return; }
      if (st === 'full') { s.full++; return; }
      s.groups++;
      if (!s.first) s.first = c;
      if (!s.freq && c.dataset.freq) s.freq = c.dataset.freq;
      var max = parseInt(c.dataset.max, 10), filled = parseInt(c.dataset.filled, 10);
      if (isNaN(max)) { s.capKnown = false; s.known = false; return; }
      s.max += max;
      if (isNaN(filled)) { s.known = false; return; }
      s.filled += filled;
      if (filled < max) s.open++;
    });
    return s;
  }

  // "Weekly on Sundays, 0:00 WET": the one group's meeting time on the visitor's own clock.
  function whenText(chip) {
    if (!chip || typeof nextOccurrenceUTC !== 'function') return '';
    var next = nextOccurrenceUTC(parseInt(chip.dataset.day, 10), parseInt(chip.dataset.hour, 10), parseInt(chip.dataset.minute, 10) || 0,
      parseFloat(chip.dataset.offset || '1'), chip.dataset.freq, chip.dataset.anchor);
    if (!next) return '';
    var tz = typeof friendlyTimeZone === 'function' ? friendlyTimeZone(next) : '';
    return next.toLocaleDateString('en-US', { weekday: 'long' }) + 's, ' +
      next.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) + (tz ? ' ' + tz : '');
  }

  function refreshBookCard() {
    var d = bookData;
    var card = document.getElementById('book-card');
    if (!d || !card) return;
    var type = d.type || 'campaign';
    var s = sessionSummary();
    var min = d.minPlayers || 3;
    var opensLater = d.openMode === 'date' && d.openAt && new Date(d.openAt + 'T00:00:00Z').getTime() > Date.now();
    // Nothing can be booked yet: the Game Master's payment account for it is not ready, or it is a
    // play-by-post game on Stripe (joining one still pays through Whop, so the server refuses it).
    var gmUnbookable = (!!d.gm && !d.bookable) || (type === 'pbp' && d.provider === 'stripe');
    // Not one session a visitor could pick: no time slots at all, or only one-shots that already ran.
    var noSessions = type !== 'pbp' && !s.groups && !s.full && !s.paused;
    var sched = document.querySelector('.article-schedule');
    var noneNote = document.getElementById('book-no-sessions');
    if (noSessions && sched && !noneNote) {
      noneNote = el('p', 'campaign-note', 'No sessions are scheduled right now.');
      noneNote.id = 'book-no-sessions';
      sched.appendChild(noneNote);
    }
    if (noneNote) noneNote.hidden = !noSessions;

    var extra = {};
    if (PREVIEW) {
      if (!d.sessionLength) extra.sessionLength = '3 to 4 hours';
      if (type === 'campaign' && !d.sessionCountMin && !d.sessionCountMax) { extra.sessionCountMin = 30; extra.sessionCountMax = 50; }
      if (!d.levelMin && !d.levelMax) { extra.levelMin = 1; extra.levelMax = 10; }
    }
    var info = Object.assign({}, d, extra);
    var strip = card.querySelector('.gmc-preview');
    if (Object.keys(extra).length && !strip) card.insertBefore(el('p', 'gmc-preview', 'Preview with sample details. Real ones show once set in your admin.'), card.firstChild);

    // Price
    if (typeof d.price === 'number') {
      document.getElementById('book-price').textContent = money(d.price);
      document.getElementById('book-price-unit').textContent = type === 'pbp' ? 'one-time' : '/ session';
    }
    var feeEl = document.getElementById('book-fee');
    feeEl.hidden = !(d.serviceFee > 0);
    if (d.serviceFee > 0) feeEl.textContent = '+ ' + money(d.serviceFee) + ' service fee';

    // Status pill
    var status = '', tone = 'open';
    if (gmUnbookable) { status = 'Opening soon'; tone = 'soon'; }
    else if (noSessions) { status = 'No sessions scheduled'; tone = 'full'; }
    else if (opensLater) { status = 'Opens ' + new Date(d.openAt + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }); tone = 'soon'; }
    else if (type !== 'pbp' && !gmUnbookable) {
      if (!s.groups && s.full) { status = 'Table full'; tone = 'full'; }
      else if (!s.groups && s.paused) { status = 'Paused for now'; tone = 'full'; }
      else if (s.known && s.groups === 1 && s.filled < min) { var need = min - s.filled; status = need + (need === 1 ? ' more player needed' : ' more players needed'); tone = 'need'; }
      else if (s.known && s.groups) { var left = s.max - s.filled; status = left === 1 ? 'Last seat left' : left + (s.groups > 1 ? ' open seats' : ' seats left'); tone = left <= 2 ? 'need' : 'open'; }
    }
    var statusEl = document.getElementById('book-status');
    statusEl.textContent = status;
    statusEl.className = 'book-status is-' + tone;
    statusEl.hidden = !status;

    // Details
    var list = document.getElementById('book-details');
    list.innerHTML = '';
    if (type === 'pbp') bookRow(list, 'pen', 'Play-by-post: ', 'play at your own pace', '');
    else if (type === 'oneshot') bookRow(list, 'one', '', 'One-shot', ', a single complete adventure');
    else if (s.groups > 1) bookRow(list, 'repeat', '', s.freq === 'biweekly' ? 'Every other week' : 'Weekly', ', ' + s.groups + ' groups to pick from');
    else {
      var when = whenText(s.first);
      bookRow(list, 'repeat', '', s.freq === 'biweekly' ? 'Every other week' : 'Weekly', when ? ' on ' + when : ' sessions');
    }
    if (opensLater) bookRow(list, 'since', 'First session from ', openDateLong(d.openAt), '');
    if (info.sessionLength && type !== 'pbp') bookRow(list, 'timer', 'Session length: ', info.sessionLength, '');
    if (type === 'campaign' && (info.sessionCountMin || info.sessionCountMax)) {
      var lo = info.sessionCountMin, hi = info.sessionCountMax;
      bookRow(list, 'hourglass', 'Campaign length: ', (lo && !hi ? 'about ' : !lo && hi ? 'up to ' : '') + rangeText(lo, hi) + ' sessions', '');
    }
    if (info.levelMin || info.levelMax) {
      var lv = info.levelMin && !info.levelMax ? 'starts at ' + info.levelMin : !info.levelMin && info.levelMax ? 'up to ' + info.levelMax : rangeText(info.levelMin, info.levelMax);
      bookRow(list, 'level', 'Character levels: ', lv, '');
    }
    if (type !== 'pbp') {
      if (s.known && s.groups === 1) bookRow(list, 'seats', '', s.filled + ' / ' + s.max, ' seats filled');
      else if (s.known && s.groups > 1) bookRow(list, 'seats', '', String(s.max - s.filled), ' open seats across ' + s.groups + ' groups');
      else if (s.capKnown && s.groups === 1) bookRow(list, 'seats', 'Up to ', String(s.max), ' players');
    }
    var facts = document.querySelector('.article-hero-facts');
    if (!d.gm && facts && /Session Zero/i.test(facts.textContent)) bookRow(list, 'gift', '', 'Session Zero is free', ', meet the table first');
    document.getElementById('book-details-block').hidden = !list.children.length;

    // The "needs more players" note, only while a single table is still filling up
    var notice = document.getElementById('book-notice');
    var needOne = !opensLater && type !== 'pbp' && !gmUnbookable && s.known && s.groups === 1 && s.filled < min;
    notice.hidden = !needOne;
    if (needOne) notice.textContent = 'This table needs at least ' + min + ' players. ' + (min - s.filled) + ' more and the party is set.';

    // Join button and the line under it: always the same gold button in the same place, on every
    // campaign by every Game Master, and only clickable when there is something to join.
    var join = document.getElementById('join-campaign-btn');
    var fine = document.getElementById('book-fine');
    if (!fine.dataset.text) fine.dataset.text = fine.textContent;
    join.hidden = false;
    if (gmUnbookable) {
      join.disabled = true;
      join.textContent = 'Opening soon';
      fine.hidden = true;
    } else if (type === 'pbp') {
      fine.hidden = false;
      fine.textContent = 'One payment joins this story. Play whenever you can, there are no scheduled sessions.';
      if (!join.dataset.pbpWired) {
        join.dataset.pbpWired = '1';
        join.disabled = false;
        join.textContent = 'Join Play-by-Post';
        var pbpStatus = el('p', 'slot-status');
        pbpStatus.id = 'pbp-join-status';
        join.insertAdjacentElement('afterend', pbpStatus);
        if (window.AshPbp) window.AshPbp.wireJoin(d.slug, join, pbpStatus);
      }
    } else {
      var allFull = !s.groups && s.full;
      var allPaused = !s.groups && !s.full && s.paused;
      fine.hidden = noSessions;
      fine.textContent = fine.dataset.text;
      join.disabled = !!(allFull || allPaused || noSessions);
      join.textContent = noSessions ? 'No sessions scheduled yet' : allFull ? 'Table is full' : allPaused ? 'Not running right now' : opensLater ? 'Reserve your seat' : type === 'oneshot' ? 'Join One-Shot' : 'Join Campaign';
    }
  }

  var bookTimer = null;
  function watchBookCard() {
    var list = document.querySelector('.article-schedule .session-list');
    if (!list || !window.MutationObserver) return;
    new MutationObserver(function () {
      clearTimeout(bookTimer);
      bookTimer = setTimeout(refreshBookCard, 40);
    }).observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-state', 'data-filled', 'data-max', 'data-freq', 'data-day', 'data-hour'] });
  }

  // The sidebar's big "Join Campaign" button: with one session group, it's the same as
  // clicking that session's own chip; with more than one, it scrolls to the list so a
  // player can pick the one that fits them instead of guessing which one this button means.
  function setupJoinButton() {
    var btn = document.getElementById('join-campaign-btn');
    if (!btn) return;
    btn.addEventListener('click', function () {
      if (bookData && bookData.type === 'pbp') return; // play-by-post joins through pbp-ui.js's own handler on this button
      var chips = Array.prototype.slice.call(document.querySelectorAll('.session-chip')).filter(function (c) { return !c.disabled; });
      if (chips.length === 1) { chips[0].click(); return; }
      var sched = document.querySelector('.article-schedule');
      if (sched && sched.scrollIntoView) sched.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }
  setupJoinButton();

  // The side column follows the page and never gets a scrollbar of its own. When it fits in the
  // window it stays put 90px from the top, as before; when it is taller (a long booking card, a short
  // screen) its "top" is lowered so it scrolls along with the page until its bottom shows, then stays.
  function fitSidebar() {
    var side = document.querySelector('.article-sidebar');
    if (!side) return;
    if (getComputedStyle(side).position !== 'sticky') { side.style.top = ''; return; }
    side.style.top = Math.min(90, window.innerHeight - side.offsetHeight) + 'px';
  }
  (function () {
    var side = document.querySelector('.article-sidebar');
    if (!side) return;
    fitSidebar();
    window.addEventListener('resize', fitSidebar);
    window.addEventListener('load', fitSidebar);
    if (window.ResizeObserver) new ResizeObserver(fitSidebar).observe(side);
  })();

  function openDateLong(ymd) {
    var p = ymd.split('-').map(Number);
    return new Date(p[0], p[1] - 1, p[2]).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
  }

  // Play-by-post has no schedule at all: text-based and asynchronous, so the "Session Time"
  // section never applies. Joining is one flat payment, made from the booking card's own Join
  // button (see refreshBookCard), so the page has the same shape as every other campaign.
  function applyPbpUi(d) {
    var schedule = document.querySelector('.article-schedule');
    if (schedule) schedule.hidden = true;
    document.querySelectorAll('.js-email-trigger').forEach(function (b) { b.remove(); });
  }

  // Once the Game Master's payout account is approved their sessions can be joined like any other,
  // even one that opens later — the seat is reserved now, the chip just says so.
  function openSeats(d, opensLater) {
    fetch(WORKER + '/pay/seats').then(function (r) { return r.ok ? r.json() : null; }).then(function (res) {
      var online = (res && res.seats) || {};
      document.querySelectorAll('.article-schedule .session-chip').forEach(function (chip) {
        var id = chip.dataset.id, s = d.slots && d.slots[id];
        if (!s) return;
        var key = id === 'default' ? d.slug : d.slug + '::' + id;
        var left = Math.max(0, (s.max || 0) - (online[key] || 0));
        var canJoin = s.enabled !== false && left > 0;
        chip.disabled = !canJoin;
        chip.dataset.filled = (s.max || 0) - left;
        if (s.enabled !== false) chip.dataset.state = left > 0 ? 'open' : 'full';
        chip.querySelector('.session-seats').textContent = left > 0 ? left + (left === 1 ? ' seat left' : ' seats left') + ' (' + (s.max - left) + '/' + s.max + ')' : 'Full';
        chip.querySelector('.session-chip-cta').textContent = s.enabled === false ? 'Paused' : left > 0 ? (opensLater ? 'Reserve seat' : 'Join') : 'Full';
        if (canJoin) chip.addEventListener('click', function () {
          var params = new URLSearchParams({ campaign: d.slug, slot: id === 'default' ? '' : id, group: s.group || '', day: s.day, hour: s.hour, minute: s.minute || 0, offset: 0, freq: s.freq || 'weekly', anchor: s.anchor || '', embed: '1' });
          if (typeof openJoinPopup === 'function') openJoinPopup('../player.html?' + params.toString());
          else window.location.href = '../player.html?' + params.toString();
        });
      });
    }).catch(function () { /* the sessions stay as they were */ });
  }

  fetch(WORKER + '/content/public?slug=' + encodeURIComponent(slug))
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (d) {
      if (!d) return;
      document.body.setAttribute('data-gm-slug', d.gm || 'ash');
      if (d.gm) gmMode(d);
      else if (d.type === 'pbp') applyPbpUi(d);
      bookData = d;
      watchBookCard();
      refreshBookCard();
      Promise.all([loadGmIdentity(d), loadReviewsAndTags(d), loadGmBio(d), renderMoreGames(d)]).then(function (r) {
        renderGmCard(r[0], r[1], r[2].profile, r[2].stats, r[3]);
      });
      if (d.title) {
        document.title = d.title + ' | Ash Tabletop';
        var t = document.getElementById('cc-title');
        if (t) t.textContent = d.title;
      }
      var eb = document.getElementById('cc-eyebrow'); if (eb && d.eyebrow) eb.textContent = d.eyebrow;
      var hk = document.getElementById('cc-hook'); if (hk && d.hook) hk.textContent = d.hook;
      var typeLabels = { campaign: 'Weekly Campaign', oneshot: 'One-Shot', pbp: 'Play-by-Post' };
      var ft = document.getElementById('cc-fact-type'); if (ft) ft.textContent = typeLabels[d.type] || 'Weekly Campaign';
      var fp = document.getElementById('cc-fact-price');
      if (fp && typeof d.price === 'number') {
        var priceTxt = '$' + (d.price % 1 === 0 ? d.price : d.price.toFixed(2)) + (d.type === 'pbp' ? ' one-time' : ' / session');
        if (d.serviceFee > 0) priceTxt += ' + $' + (d.serviceFee % 1 === 0 ? d.serviceFee : d.serviceFee.toFixed(2)) + ' fee';
        fp.textContent = priceTxt;
      }
      var im = document.getElementById('cc-banner');
      if (im && d.bannerUrl) {
        im.src = d.bannerUrl;
        im.alt = d.title || im.alt;
        im.hidden = false;
        var ph = document.getElementById('cc-banner-placeholder');
        if (ph) ph.hidden = true;
        if (needsTheme) window.AshCampaignColors.learn(slug, d.bannerUrl, function (color, hue) { window.AshCampaignColors.applyPageTheme(hue); });
      }
      paragraphs(document.getElementById('cc-intro'), d.intro, true);
      paragraphs(document.getElementById('cc-world'), d.world, false);
      paragraphs(document.getElementById('cc-stakes'), d.stakes, false);
      paragraphs(document.getElementById('cc-audience'), d.audience, false, true);

      setMeta('meta[name="description"]', d.hook);
      setMeta('meta[property="og:description"]', d.hook);
      setMeta('meta[name="twitter:description"]', d.hook);
      if (d.title) {
        setMeta('meta[property="og:title"]', d.title + ' | Ash Tabletop');
        setMeta('meta[name="twitter:title"]', d.title + ' | Ash Tabletop');
      }
      if (d.bannerUrl) {
        setMeta('meta[property="og:image"]', d.bannerUrl);
        setMeta('meta[name="twitter:image"]', d.bannerUrl);
      }
    })
    .catch(function () { /* the page's own static text stays exactly as it was */ });
})();
