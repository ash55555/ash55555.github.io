// "Tip" button on a Game Master's profile page. A player picks an amount (and can write a short note), pays on
// Stripe's own secure form, and the Game Master gets the money and a notice. Shown only when that Game Master can take tips.
(function () {
  var WORKER = 'https://ash-tabletop-announcements.ash-tabletop.workers.dev';
  var slug = (document.body.getAttribute('data-gm-slug') || '').toLowerCase();
  var actions = document.querySelector('.profile-main .hero-actions');
  if (!slug || !actions) return;
  var AMOUNTS = [3, 5, 10, 20];
  var DOLLAR = String.fromCharCode(36);
  var info = null, modal = null, amount = 5;

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function api(action, body) {
    var user = window.firebase && firebase.auth && firebase.auth().currentUser;
    if (!user) return Promise.reject(new Error('Please log in first.'));
    return user.getIdToken().then(function (idToken) {
      return fetch(WORKER + '/tip/' + action, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ idToken: idToken }, body || {})) });
    }).then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || 'Something went wrong.'); return d; }); });
  }
  var stripeJsPromise = null;
  function loadStripeJs() {
    if (window.Stripe) return Promise.resolve();
    if (!stripeJsPromise) stripeJsPromise = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = 'https://js.stripe.com/v3/';
      s.onload = resolve;
      s.onerror = function () { reject(new Error('The payment form could not load. Please try again.')); };
      document.head.appendChild(s);
    });
    return stripeJsPromise;
  }

  function close() { if (modal) { modal.remove(); modal = null; document.body.classList.remove('modal-open'); } }

  function open() {
    var user = window.firebase && firebase.auth && firebase.auth().currentUser;
    if (!user) { var login = document.querySelector('.nav-login'); if (login) login.click(); else window.alert('Please log in to leave a tip.'); return; }
    close();
    modal = el('div', 'tip-modal');
    modal.innerHTML = '<div class="tip-dialog" role="dialog" aria-modal="true"><button type="button" class="tip-x" aria-label="Close">&times;</button><div class="tip-body"></div></div>';
    document.body.appendChild(modal);
    document.body.classList.add('modal-open');
    modal.addEventListener('click', function (e) { if (e.target === modal) close(); });
    modal.querySelector('.tip-x').addEventListener('click', close);
    stepAmount();
  }
  function body() { return modal.querySelector('.tip-body'); }

  function stepAmount() {
    var b = body();
    b.className = 'tip-body';
    b.innerHTML = '';
    b.appendChild(el('h3', null, 'Tip ' + info.name));
    b.appendChild(el('p', 'tip-sub', 'A thank you for the games.'));
    var chips = el('div', 'tip-chips');
    var custom = el('input', 'tip-custom');
    custom.type = 'number'; custom.min = String(info.min); custom.max = String(info.max); custom.step = '1'; custom.placeholder = 'Other';
    AMOUNTS.forEach(function (n) {
      var c = el('button', 'tip-chip' + (n === amount ? ' on' : ''), DOLLAR + n);
      c.type = 'button';
      c.addEventListener('click', function () { amount = n; custom.value = ''; Array.prototype.forEach.call(chips.querySelectorAll('.tip-chip'), function (x) { x.classList.toggle('on', x === c); }); });
      chips.appendChild(c);
    });
    custom.addEventListener('input', function () { var v = parseFloat(custom.value); if (v > 0) { amount = v; Array.prototype.forEach.call(chips.querySelectorAll('.tip-chip'), function (x) { x.classList.remove('on'); }); } });
    var other = el('label', 'tip-other');
    other.append(el('span', null, DOLLAR), custom);
    chips.appendChild(other);
    b.appendChild(chips);
    var msg = el('textarea', 'tip-msg');
    msg.rows = 3; msg.maxLength = 200; msg.placeholder = 'Add a short note (optional)';
    b.appendChild(msg);
    var status = el('p', 'tip-status');
    var go = el('button', 'btn btn-primary tip-go', 'Continue');
    go.type = 'button';
    go.addEventListener('click', function () {
      if (!(amount >= info.min && amount <= info.max)) { status.textContent = 'A tip can be from ' + DOLLAR + info.min + ' to ' + DOLLAR + info.max + '.'; return; }
      go.disabled = true; status.textContent = 'Getting the secure payment form...';
      api('start', { slug: slug, amount: amount, message: msg.value }).then(function (d) { stepPay(d); })
        .catch(function (err) { status.textContent = err.message; go.disabled = false; });
    });
    b.append(status, go, el('p', 'tip-fine', 'You pay on our secure payment form, so your card details never touch this website. Tips are not refundable through the site.'));
  }

  function stepPay(d) {
    var b = body();
    b.innerHTML = '';
    b.appendChild(el('h3', null, DOLLAR + d.amount + ' for ' + d.name));
    var note = el('p', 'tip-sub', 'Enter your card below.');
    var host = el('div', 'tip-embed');
    b.append(note, host);
    var status = el('p', 'tip-status');
    var go = el('button', 'btn btn-primary tip-go', 'Pay ' + DOLLAR + d.amount);
    go.type = 'button';
    go.disabled = true;
    b.append(status, go);
    function confirm(tries) {
      api('confirm', { tipId: d.tipId }).then(function (r) {
        if (r.ok) { stepThanks(d.amount); return; }
        if (tries > 0) setTimeout(function () { confirm(tries - 1); }, 2500);
        else status.textContent = 'We are still waiting to confirm your payment. If you were charged, it will be counted shortly.';
      }).catch(function () { if (tries > 0) setTimeout(function () { confirm(tries - 1); }, 2500); });
    }
    loadStripeJs().then(function () {
      var stripe = window.Stripe(d.publishableKey, { stripeAccount: d.connectedAccountId });
      var elements = stripe.elements({ clientSecret: d.clientSecret });
      var paymentElement = elements.create('payment');
      paymentElement.mount(host);
      go.disabled = false;
      go.addEventListener('click', function () {
        go.disabled = true; status.textContent = 'Paying...';
        stripe.confirmPayment({ elements: elements, redirect: 'if_required' }).then(function (res) {
          if (res.error) { status.textContent = res.error.message || 'Your tip could not be paid. Please try again.'; go.disabled = false; return; }
          confirm(8);
        });
      });
    }).catch(function (err) { note.textContent = err.message; });
  }

  function stepThanks(paid) {
    var b = body();
    b.innerHTML = '';
    b.className = 'tip-body tip-thanks';
    b.append(el('div', 'tip-party', String.fromCodePoint(127881)), el('h3', null, 'Thank you!'),
      el('p', 'tip-sub', info.name + ' has your ' + (paid ? DOLLAR + paid + ' ' : '') + 'tip and will be told it came from you.'));
    var ok = el('button', 'btn btn-primary tip-go', 'Close');
    ok.type = 'button';
    ok.addEventListener('click', close);
    b.appendChild(ok);
  }

  fetch(WORKER + '/tip/status?slug=' + encodeURIComponent(slug)).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
    if (!d || !d.ok) return;
    info = d;
    var btn = el('button', 'btn js-tip');
    btn.type = 'button';
    btn.innerHTML = '<span class="tip-heart">' + String.fromCodePoint(10084, 65039) + '</span> <span></span>';
    btn.lastChild.textContent = 'Tip ' + d.name;
    btn.addEventListener('click', open);
    actions.appendChild(btn);
    // A link ending in #tip (the one Game Masters copy from their dashboard) opens the tip window straight away.
    if (window.location.hash === '#tip' && !/[?&]tip=/.test(window.location.search)) {
      var openWhenReady = function () {
        var u = window.firebase && firebase.auth && firebase.auth().currentUser;
        if (u) { open(); return; }
        // Not logged in yet: ask them to log in, then open the window once they are.
        if (window.firebase && firebase.auth) { var off2 = firebase.auth().onAuthStateChanged(function (user) { if (user) { off2(); open(); } }); }
        open();
      };
      if (window.firebase && firebase.auth) { var off1 = firebase.auth().onAuthStateChanged(function () { off1(); openWhenReady(); }); } else openWhenReady();
    }
  }).catch(function () {});
})();
