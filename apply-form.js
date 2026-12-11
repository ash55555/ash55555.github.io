// The "Apply to be a Game Master" form (apply.html). Sends to the Worker's /apply/submit; Ash reads
// them in the Applications tab of her dashboard. On localhost, ?preview=1 shows everything without sending.
(function () {
  var WORKER = 'https://ash-tabletop-announcements.ash-tabletop.workers.dev';
  var local = ['localhost', '127.0.0.1'].indexOf(window.location.hostname) !== -1;
  var PREVIEW = local && new URLSearchParams(window.location.search).get('preview') === '1';

  // Same answers the Worker accepts (worker/src/apply.js).
  var EXPERIENCE = ['Less than a year', '1 to 2 years', '3 to 5 years', '6 to 10 years', 'More than 10 years'];
  var PAID = ['Yes, regularly', 'A few times', 'Not yet'];

  var C = window.GmCatalog || {};
  var ALL_SYSTEMS = C.SYSTEMS || ['D&D 5e', 'D&D 5.5 (2024)', 'Pathfinder 2e', 'Call of Cthulhu'];
  var SYSTEMS = ALL_SYSTEMS.filter(function (s) { return s !== 'Other TTRPG systems'; });
  var PLATFORMS = (C.TOOLS || ['Roll20', 'Discord', 'Foundry VTT']).filter(function (t) {
    return ALL_SYSTEMS.indexOf(t) === -1 && t !== 'Syrinscape';
  });
  var LANGUAGES = C.LANGUAGES || ['English'];

  function $(id) { return document.getElementById(id); }
  var form = $('ap-form'), status = $('ap-status'), btn = $('ap-submit');
  if (!form) return;
  if (PREVIEW) $('ap-preview-note').hidden = false;

  // "Apply to be a GM" links straight to the form (apply.html#ap-form). The browser's own jump can get lost
  // while fonts and the page settle, so jump again once everything has loaded, unless they already scrolled.
  if (window.location.hash === '#ap-form') {
    window.addEventListener('load', function () {
      if (window.scrollY > 40) return;
      var top = form.getBoundingClientRect().top + window.scrollY - 84;
      window.scrollTo({ top: Math.max(0, top), behavior: 'instant' });
    });
  }

  // ---------- pick one (pills) ----------
  function pills(box, name, options) {
    options.forEach(function (o) {
      var lab = document.createElement('label');
      lab.className = 'ap-pill';
      var input = document.createElement('input');
      input.type = 'radio'; input.name = name; input.value = o;
      lab.appendChild(input);
      lab.appendChild(document.createTextNode(o));
      box.appendChild(lab);
    });
    box.addEventListener('change', function () { box.classList.remove('ap-bad'); });
  }
  function picked(name) {
    var c = form.querySelector('input[name="' + name + '"]:checked');
    return c ? c.value : '';
  }
  pills($('ap-exp'), 'ap-exp', EXPERIENCE);
  pills($('ap-paid'), 'ap-paid', PAID);

  // ---------- pick many (chips) ----------
  function chip(box, text, custom) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'ap-chip' + (custom ? ' custom' : '');
    b.textContent = text;
    b.setAttribute('aria-pressed', custom ? 'true' : 'false');
    if (custom) b.title = 'Remove';
    box.appendChild(b);
    return b;
  }
  function chips(box, options) {
    options.forEach(function (o) { chip(box, o, false); });
    box.addEventListener('click', function (e) {
      var b = e.target.closest('.ap-chip');
      if (!b) return;
      if (b.classList.contains('custom')) { b.remove(); return; }
      b.setAttribute('aria-pressed', b.getAttribute('aria-pressed') === 'true' ? 'false' : 'true');
      box.classList.remove('ap-bad');
    });
  }
  function chosen(box) {
    return Array.prototype.map.call(box.querySelectorAll('.ap-chip[aria-pressed="true"]'), function (b) { return b.textContent; });
  }
  chips($('ap-sys'), SYSTEMS);
  chips($('ap-plat'), PLATFORMS);
  chips($('ap-lang'), LANGUAGES);

  // A system that is not in the list: typed in, then shown as its own chip (tap it to remove).
  function addSystem() {
    var input = $('ap-sys-add');
    var v = input.value.replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!v) { input.focus(); return; }
    var box = $('ap-sys');
    var same = Array.prototype.filter.call(box.querySelectorAll('.ap-chip'), function (b) { return b.textContent.toLowerCase() === v.toLowerCase(); })[0];
    if (same) same.setAttribute('aria-pressed', 'true');
    else if (box.querySelectorAll('.ap-chip.custom').length < 5) chip(box, v, true);
    box.classList.remove('ap-bad');
    input.value = '';
    input.focus();
  }
  $('ap-sys-add-btn').addEventListener('click', addSystem);
  $('ap-sys-add').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); addSystem(); } });

  // ---------- small helpers ----------
  var about = $('ap-about'), count = $('ap-about-count');
  function updateCount() {
    var n = about.value.trim().length;
    count.textContent = about.value.length + ' / 2000';
    count.classList.toggle('ok', n >= 20);
  }
  about.addEventListener('input', updateCount);
  ['ap-name', 'ap-email', 'ap-about'].forEach(function (id) { $(id).addEventListener('input', function () { this.classList.remove('ap-bad'); }); });
  $('ap-adult').addEventListener('change', function () { $('ap-adult-box').classList.remove('ap-bad'); });

  var timezone = '';
  try { timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* older browser */ }

  // ---------- signed in or not ----------
  var currentUser = null;
  function showWho(user) {
    currentUser = user || null;
    $('ap-who-out').hidden = !!user;
    $('ap-who-in').hidden = !user;
    var email = $('ap-email');
    if (user) {
      $('ap-who-email').textContent = user.email || user.displayName || 'your account';
      if (user.email) { email.value = user.email; email.readOnly = true; email.classList.remove('ap-bad'); }
      if (!$('ap-name').value && user.displayName) $('ap-name').value = user.displayName;
      $('ap-email-hint').textContent = 'From your account. It is never shown on the site.';
    } else {
      if (email.readOnly) { email.readOnly = false; email.value = ''; }
      $('ap-email-hint').textContent = 'We reply here. It is never shown on the site.';
    }
  }
  showWho(null);
  if (window.firebase && firebase.auth) firebase.auth().onAuthStateChanged(showWho);

  // ---------- sending ----------
  function say(msg, bad) { status.textContent = msg; status.className = 'ap-status' + (bad ? ' err' : ''); }
  function problem(el, msg) {
    el.classList.add('ap-bad');
    say(msg, true);
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (el.focus && el.tagName !== 'DIV' && el.tagName !== 'LABEL') el.focus({ preventScroll: true });
    return false;
  }

  function collect() {
    return {
      name: $('ap-name').value.trim(),
      email: $('ap-email').value.trim(),
      experience: picked('ap-exp'),
      paid: picked('ap-paid'),
      systems: chosen($('ap-sys')),
      platforms: chosen($('ap-plat')),
      languages: chosen($('ap-lang')),
      about: about.value.trim(),
      link: $('ap-link').value.trim(),
      timezone: timezone,
      adult: $('ap-adult').checked,
      website: $('ap-website').value
    };
  }

  function check(a) {
    if (a.name.length < 2) return problem($('ap-name'), 'Please tell us your name.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(a.email)) return problem($('ap-email'), 'Please enter a valid email address so we can reply.');
    if (!a.experience) return problem($('ap-exp'), 'Please pick how long you have been a Game Master.');
    if (!a.systems.length) return problem($('ap-sys'), 'Please pick at least one system you love to run.');
    if (a.about.length < 20) return problem(about, 'Please tell us a little about your table (a couple of sentences is plenty).');
    if (!a.adult) return problem($('ap-adult-box'), 'Please confirm you are 18 or older.');
    return true;
  }

  function done(a) {
    var first = a.name.split(/\s+/)[0];
    var msg = $('ap-done-msg');
    msg.textContent = '';
    msg.appendChild(document.createTextNode('Thank you, ' + first + '. We read every application ourselves and will get back to you '));
    if (currentUser) {
      msg.appendChild(document.createTextNode('in your Messages on this site.'));
    } else {
      msg.appendChild(document.createTextNode('by email at '));
      var b = document.createElement('b'); b.textContent = a.email;
      msg.appendChild(b);
      msg.appendChild(document.createTextNode('.'));
    }
    $('ap-start').hidden = true;
    var box = $('ap-done');
    box.hidden = false;
    window.scrollTo(0, 0);
    box.focus({ preventScroll: true });
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    say('');
    var a = collect();
    if (!check(a)) return;
    btn.disabled = true;
    btn.textContent = 'Sending...';
    if (PREVIEW) { setTimeout(function () { done(a); }, 500); return; }

    (currentUser ? currentUser.getIdToken() : Promise.resolve(null)).then(function (idToken) {
      if (idToken) a.idToken = idToken;
      return fetch(WORKER + '/apply/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(a) });
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok || !d.ok) throw new Error(d.error || 'Something went wrong. Please try again in a moment.');
        return d;
      });
    }).then(function () { done(a); }).catch(function (err) {
      say(err && err.message && !/Failed to fetch|NetworkError/i.test(err.message) ? err.message : 'Could not reach the site. Check your connection and try again.', true);
      btn.disabled = false;
      btn.textContent = 'Send my application';
    });
  });
})();
