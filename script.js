// All campaign session times in the HTML are authored in one fixed reference
// time zone (the data-offset on each chip). This finds each session's next real-world occurrence in UTC, then
// lets the browser render it in the visitor's own local timezone automatically.

// freq ("weekly", the default, "biweekly" or "once") and anchor (a slot's "YYYY-MM-DD" date,
// for biweekly its first session, for a one-shot its only one) are optional, mirroring the
// Worker's own nextStart/anchorTimestamp in worker/src/pay.js — a biweekly slot only counts
// the occurrence every 14 days from that date, and a one-shot has no occurrence but that date.
function nextOccurrenceUTC(sourceDay, sourceHour, minute, offsetHours, freq, anchor) {
  let utcHour = sourceHour - offsetHours;
  let dayShift = 0;
  if (utcHour < 0) {
    utcHour += 24;
    dayShift = -1;
  } else if (utcHour >= 24) {
    utcHour -= 24;
    dayShift = 1;
  }
  const utcDay = (sourceDay + dayShift + 7) % 7;
  const now = new Date();
  const anchorMatch = (freq === 'biweekly' || freq === 'once') && anchor ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(anchor) : null;
  const anchorTs = anchorMatch ? Date.UTC(+anchorMatch[1], +anchorMatch[2] - 1, +anchorMatch[3], utcHour, minute) : null;

  if (freq === 'once') return anchorTs != null && anchorTs > now.getTime() ? new Date(anchorTs) : null;

  const horizon = freq === 'biweekly' && anchorTs != null ? 16 : 8;
  for (let i = 0; i < horizon; i++) {
    const candidate = new Date(Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + i,
      utcHour,
      minute,
      0,
      0
    ));
    if (candidate.getUTCDay() !== utcDay || candidate.getTime() <= now.getTime()) continue;
    if (anchorTs == null) return candidate;
    const sinceAnchorDays = Math.round((candidate.getTime() - anchorTs) / 86400000);
    if (((sinceAnchorDays % 14) + 14) % 14 === 0) return candidate;
  }
  return null;
}

function formatLocal(date) {
  const weekday = date.toLocaleDateString(undefined, { weekday: 'long' });
  const monthDay = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const time = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

  const tzName = typeof friendlyTimeZone === 'function' ? friendlyTimeZone(date) : '';

  return `Next: ${weekday}, ${monthDay} · ${time}${tzName ? ' ' + tzName : ''}`;
}

function renderSessionChips() {
  document.querySelectorAll('.session-chip').forEach((chip) => {
    const day = parseInt(chip.dataset.day, 10);
    const hour = parseInt(chip.dataset.hour, 10);
    const minute = parseInt(chip.dataset.minute, 10);
    const offset = parseFloat(chip.dataset.offset || '1');
    const source = chip.dataset.source || '';

    const next = nextOccurrenceUTC(day, hour, minute, offset);
    const mainEl = chip.querySelector('.session-main');
    const subEl = chip.querySelector('.session-sub');

    if (next && mainEl) {
      mainEl.textContent = formatLocal(next);
    }
    if (subEl) {
      subEl.textContent = 'Weekly session, shown in your time zone';
    }

    const key = sessionKey(chip.dataset.campaign, chip.dataset.slot);
    const seats = SESSION_SEATS[key];
    const seatsEl = chip.querySelector('.session-seats');
    const ctaEl = chip.querySelector('.session-chip-cta');

    if (seats) {
      const remaining = seats.max - seats.filled;
      if (seatsEl) {
        seatsEl.textContent = remaining > 0
          ? `${remaining} seat${remaining === 1 ? '' : 's'} left (${seats.filled}/${seats.max})`
          : `Full (${seats.filled}/${seats.max})`;
      }
      if (remaining <= 0) {
        chip.classList.add('is-full');
        chip.disabled = true;
        if (ctaEl) ctaEl.textContent = 'Full';
      }
    }
  });
}

function setupNavToggle() {
  const toggle = document.querySelector('.nav-toggle');
  const links = document.querySelector('.nav-links');
  if (!toggle || !links) return;

  toggle.addEventListener('click', () => {
    const isOpen = links.classList.toggle('open');
    toggle.setAttribute('aria-expanded', String(isOpen));
  });

  links.querySelectorAll('a').forEach((link) => {
    link.addEventListener('click', () => {
      links.classList.remove('open');
      toggle.setAttribute('aria-expanded', 'false');
    });
  });
}

// The message form goes to the site's own server (worker/src/contact.js), which emails Ash.
// Ash's address lives only there, never in this file or the HTML.
const CONTACT_FORM_ENDPOINT = 'https://ash-tabletop-announcements.ash-tabletop.workers.dev/contact/send';

// Every "join this game" entry point on the site (session time chips, the old PayPal
// button) opens the email form: players write to Ash, and once they have talked, Ash
// sends a personal link to actually sign up. Discord is not used for contact.

// Same Cloudflare Worker that sends announcements (see worker/src/index.js)
// also verifies the reCAPTCHA token on sign-up, since the secret key it
// needs to do that can never live in this file.
const RECAPTCHA_VERIFY_URL = 'https://ash-tabletop-announcements.ash-tabletop.workers.dev/verify-recaptcha';
const WELCOME_EMAIL_URL = 'https://ash-tabletop-announcements.ash-tabletop.workers.dev/welcome-email';

// Fire-and-forget: a new subscriber should never see an error over an
// optional welcome email, so failures here are silent.
function sendWelcomeEmail(user) {
  user.getIdToken()
    .then((idToken) => fetch(WELCOME_EMAIL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: idToken }),
    }))
    .catch(() => {});
}

// The data below (PayPal links, subscription plan IDs, seat counts) is real
// and still valid — kept for reference and for whenever Ash wants to resume
// a direct-payment flow, or reuse a specific plan link when she personally
// sends someone their signup link after talking. Nothing on the site wires
// into PAYPAL_LINKS or SESSION_PLAN_IDS anymore; every click just opens the email form.
const PAYPAL_LINKS = {
  'flying-city': null,
  'curse-of-strahd': null,
  'ravenloft-undead-survival': null,
  'crooked-moon': null,
  'witchlight': null,
};

// Subscribe links per individual session slot (campaign + group, where a
// campaign runs more than one weekly slot). Filled in once Ash has a
// subscription link per slot — until then, clicking a time slot falls back
// to chat so players can still ask about that specific slot.
const SESSION_SUBSCRIBE_LINKS = {
  'flying-city': null,
  'curse-of-strahd::A': null,
  'curse-of-strahd::B': null,
  'ravenloft-undead-survival': null,
  'crooked-moon::A': null,
  'crooked-moon::B': null,
  'crooked-moon::C': null,
  'witchlight': null,
};

// Real PayPal subscription plan IDs per session slot, rendered as an actual
// embedded PayPal button (via PayPal's own JS SDK) in a popup — not just a
// link out. Filled in as Ash creates each plan; null slots fall back to
// SESSION_SUBSCRIBE_LINKS, then to chat.
const PAYPAL_CLIENT_ID = 'BAA-5rNCwRVkvFFVtHEDpW7dAuu2dLQiT52yPcgZp58AznxEI6Ww7e1zpYCLH8Ea332hoW2R3SUCuIcVnM';

const SESSION_PLAN_IDS = {
  'flying-city': 'P-7SU49717KD941740NNKJ5MUI',
  'curse-of-strahd::A': 'P-96854614WE5575828NKJ5S2A',
  'curse-of-strahd::B': 'P-3V025331GW1160035NKJ5DJA',
  'ravenloft-undead-survival': 'P-2AU9256410078093GNKJ5VPY',
  'crooked-moon::A': 'P-0WY84596LB169710DNKJ5QVI',
  'crooked-moon::B': 'P-06V49763KG2775057NKJ5TTY',
  'crooked-moon::C': 'P-2XX59202BM273011RNKJ5UJY',
  'witchlight': 'P-5TK70470Y7592312HNKJ5WPA',
};

// Seat counts per session slot, updated by hand as players join/leave (this
// is a static site — there's no backend to track signups automatically).
// A slot with no entry here shows no seat count and is never marked full.
const SESSION_SEATS = {
  'flying-city': { filled: 4, max: 5 },
  'curse-of-strahd::A': { filled: 3, max: 5 },
  'curse-of-strahd::B': { filled: 4, max: 5 },
  'curse-of-strahd::-P22OPz1OxBjVAbzihu4': { filled: 4, max: 5 },
  'ravenloft-undead-survival': { filled: 4, max: 5 },
  'crooked-moon::A': { filled: 4, max: 5 },
  'crooked-moon::B': { filled: 3, max: 5 },
  'crooked-moon::C': { filled: 3, max: 5 },
  'witchlight': { filled: 4, max: 5 },
};

function openChatFallback() {
  if (window.AshOpenEmailForm) window.AshOpenEmailForm();
  else window.location.href = '/ash.html#contact';
}

function sessionKey(campaign, slot) {
  return slot ? `${campaign}::${slot}` : campaign;
}

let paypalSdkPromise = null;

function loadPaypalSdk() {
  if (paypalSdkPromise) return paypalSdkPromise;
  paypalSdkPromise = new Promise((resolve, reject) => {
    if (window.paypal) {
      resolve(window.paypal);
      return;
    }
    const script = document.createElement('script');
    script.src = `https://www.paypal.com/sdk/js?client-id=${PAYPAL_CLIENT_ID}&vault=true&intent=subscription`;
    script.setAttribute('data-sdk-integration-source', 'button-factory');
    script.onload = () => resolve(window.paypal);
    script.onerror = () => reject(new Error('PayPal SDK failed to load'));
    document.head.appendChild(script);
  });
  return paypalSdkPromise;
}

function openPaypalModal(planId, label) {
  const modal = document.getElementById('paypal-modal');
  if (!modal) return;
  const sub = modal.querySelector('#paypal-modal-sub');
  const slot = modal.querySelector('#paypal-button-slot');

  slot.innerHTML = '';
  sub.textContent = label ? `Subscribing to: ${label}` : '';
  modal.hidden = false;
  document.body.classList.add('modal-open');

  loadPaypalSdk()
    .then((paypal) => {
      if (!paypal || modal.hidden) return;
      paypal.Buttons({
        style: { shape: 'rect', color: 'gold', layout: 'vertical', label: 'subscribe' },
        createSubscription: (data, actions) => actions.subscription.create({ plan_id: planId }),
        onApprove: (data) => {
          sub.textContent = "You're subscribed! See you at the table.";
          slot.innerHTML = '';
        },
      }).render('#paypal-button-slot');
    })
    .catch(() => {
      sub.textContent = "PayPal couldn't load. Please email Ash instead.";
    });
}

function setupPaypalModal() {
  const modal = document.getElementById('paypal-modal');
  if (!modal) return;
  const closeModal = () => {
    modal.hidden = true;
    document.body.classList.remove('modal-open');
  };
  modal.querySelectorAll('.js-modal-close').forEach((el) => el.addEventListener('click', closeModal));
  modal.addEventListener('click', (event) => {
    if (event.target === modal) closeModal();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !modal.hidden) closeModal();
  });
}

// Opens the join page inside a popup on the current page, so visitors never
// leave the campaign they were reading.
let joinModal = null;
function openJoinPopup(src) {
  if (!joinModal) {
    joinModal = document.createElement("div");
    joinModal.className = "modal join-modal";
    joinModal.hidden = true;
    joinModal.innerHTML =
      '<div class="modal-dialog join-dialog" role="dialog" aria-modal="true" aria-label="Join this game">' +
      '<button type="button" class="modal-close" aria-label="Close"><svg class="icon" viewBox="0 0 24 24"><path d="M5 5l14 14M19 5L5 19"/></svg></button>' +
      '<iframe title="Join this game" src="about:blank"></iframe></div>';
    document.body.appendChild(joinModal);
    const close = () => {
      joinModal.hidden = true;
      joinModal.querySelector("iframe").src = "about:blank";
      document.body.classList.remove("modal-open");
    };
    joinModal.querySelector(".modal-close").addEventListener("click", close);
    joinModal.addEventListener("click", (event) => { if (event.target === joinModal) close(); });
    document.addEventListener("keydown", (event) => { if (event.key === "Escape" && !joinModal.hidden) close(); });
  }
  joinModal.querySelector("iframe").src = src;
  joinModal.hidden = false;
  document.body.classList.add("modal-open");
}

// Below this width, joining opens player.html as its own real page instead
// of inside the iframe-in-an-iframe popup (this page's join modal, wrapping
// Whop's own embedded card element). That double nesting is what desktop
// browsers tolerate but phones often don't: Google Sign-In refuses to run
// inside a nested iframe at all, and mobile Safari/Chrome partition an
// iframe-within-an-iframe's storage aggressively enough that the login or
// the card form can silently fail to work. A normal top-level page sidesteps
// both, at the small cost of leaving the campaign page to do it.
const MOBILE_JOIN_BREAKPOINT = 720;

// Makes one session chip open the join page. Chips made after the page loaded (a group added in the admin)
// use it too, so every group opens its own join page.
function wireSessionChip(chip) {
  if (chip.__wired) return;
  chip.__wired = true;
  chip.addEventListener("click", () => {
      const isMobile = window.innerWidth <= MOBILE_JOIN_BREAKPOINT;
      const params = new URLSearchParams({
        campaign: chip.dataset.campaign || "",
        slot: chip.dataset.slot || "",
        group: chip.dataset.group || "",
        day: chip.dataset.day || "0",
        hour: chip.dataset.hour || "0",
        minute: chip.dataset.minute || "0",
        offset: chip.dataset.offset || "1",
      });
      if (new URLSearchParams(window.location.search).get("demo") === "1") params.set("demo", "1");
      const seatsText = (chip.querySelector(".session-seats") || {}).textContent || "";
      const seatsMatch = seatsText.match(/\((\d+)\/(\d+)\)/);
      if (seatsMatch) {
        params.set("filled", seatsMatch[1]);
        params.set("max", seatsMatch[2]);
      }
      const base = window.location.pathname.includes("/blog/") ? "../player.html" : "player.html";
      const url = base + "?" + params.toString();
      window.location.href = url; // joining is its own page now, on every screen size
    });
}
window.AshWireSessionChip = wireSessionChip;

function setupSessionButtons() {
  document.querySelectorAll(".session-chip").forEach(wireSessionChip);
}

function setupClickableCards() {
  document.querySelectorAll('[data-href]').forEach((card) => {
    card.addEventListener('click', (event) => {
      if (event.target.closest('a, button')) return;
      window.location.href = card.dataset.href;
    });
  });
}

function setupEmailModal() {
  const modal = document.getElementById('email-modal');
  if (!modal) return;

  const form = modal.querySelector('#email-form');
  const status = modal.querySelector('.modal-status');
  const closeEls = modal.querySelectorAll('.js-modal-close');
  let lastFocused = null;

  function openModal() {
    lastFocused = document.activeElement;
    modal.hidden = false;
    document.body.classList.add('modal-open');
    const firstField = form.querySelector('input, textarea');
    if (firstField) firstField.focus();
  }

  function closeModal() {
    modal.hidden = true;
    document.body.classList.remove('modal-open');
    if (lastFocused && typeof lastFocused.focus === 'function') lastFocused.focus();
  }

  window.AshOpenEmailForm = openModal;
  document.addEventListener('click', (event) => {
    const t = event.target.closest && event.target.closest('.js-email-trigger');
    if (!t) return;
    event.preventDefault();
    openModal();
  });
  closeEls.forEach((el) => el.addEventListener('click', closeModal));
  modal.addEventListener('click', (event) => {
    if (event.target === modal) closeModal();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !modal.hidden) closeModal();
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submitBtn = form.querySelector('button[type="submit"]');

    submitBtn.disabled = true;
    status.textContent = 'Sending…';
    status.className = 'modal-status';

    try {
      const response = await fetch(CONTACT_FORM_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.fromEntries(new FormData(form))),
      });

      if (response.ok) {
        status.textContent = "Message sent! Ash will get back to you soon.";
        status.className = 'modal-status modal-status-success';
        form.reset();
        setTimeout(closeModal, 1800);
      } else {
        const data = await response.json().catch(() => ({}));
        status.textContent = data.error || 'Something went wrong sending that. Please try again in a moment.';
        status.className = 'modal-status modal-status-error';
      }
    } catch (err) {
      status.textContent = 'Something went wrong sending that. Please try again in a moment.';
      status.className = 'modal-status modal-status-error';
    } finally {
      submitBtn.disabled = false;
    }
  });
}

// Lets a visitor create a Firebase Auth account (or log into an existing one)
// and marks them as subscribed to game announcements. Subscribing is just
// "having an account" — signing up writes subscribers/{uid} automatically,
// no separate opt-in step, matching what Ash asked for.
function setupSignupModal() {
  const triggers = document.querySelectorAll('.js-signup-trigger');
  const loginTrigger = document.querySelector('.nav-login');
  const signupTrigger = document.querySelector('.nav-cta.js-signup-trigger');
  const modal = document.getElementById('signup-modal');
  if (!triggers.length || !modal) return;
  modal.classList.add('fx'); // this window fades in; the other pop-ups do not

  const form = modal.querySelector('#signup-form');
  const emailInput = modal.querySelector('#signup-email');
  const passwordInput = modal.querySelector('#signup-password');
  const confirmInput = modal.querySelector('#signup-password-confirm');
  const confirmLabel = modal.querySelector('#signup-confirm-label');
  const recaptchaWrap = modal.querySelector('#signup-recaptcha');
  const submitBtn = form.querySelector('button[type="submit"]');
  const googleBtn = modal.querySelector('#signup-google-btn');
  const status = modal.querySelector('.modal-status');
  const title = modal.querySelector('#signup-modal-title');
  const sub = modal.querySelector('#signup-modal-sub');
  const modeToggle = modal.querySelector('#signup-mode-toggle');
  const forgotBtn = modal.querySelector('#signup-forgot');
  const closeEls = modal.querySelectorAll('.js-modal-close');
  const guestView = modal.querySelector('#signup-guest-view');
  const memberView = modal.querySelector('#signup-member-view');
  const memberEmail = modal.querySelector('#signup-member-email');
  const logoutBtn = modal.querySelector('#signup-logout-btn');
  let lastFocused = null;
  let mode = 'signup';
  let currentUser = null;

  // Reflects sign-in state both in the nav (so it's visible without opening
  // anything) and inside the modal itself (so opening it confirms clearly
  // they're already on the list, instead of showing the sign-up form again).
  const navUserEl = document.getElementById('nav-user');

  function applyAuthState(user) {
    currentUser = user;
    if (user) {
      signupTrigger.hidden = true;
      if (loginTrigger) loginTrigger.hidden = true;
      if (navUserEl && typeof AshNav !== 'undefined') AshNav.mount(navUserEl, user);
      guestView.hidden = true;
      memberView.hidden = false;
      memberEmail.textContent = user.email;
      title.textContent = "You're In!";
      sub.textContent = "You're all set to hear about new games.";
    } else {
      signupTrigger.hidden = false;
      signupTrigger.textContent = 'Sign Up';
      if (loginTrigger) loginTrigger.hidden = false;
      if (navUserEl && typeof AshNav !== 'undefined') AshNav.unmount(navUserEl);
      guestView.hidden = false;
      memberView.hidden = true;
      applyMode();
    }
  }

  function applyMode() {
    const isSignup = mode === 'signup';
    confirmInput.hidden = !isSignup;
    confirmLabel.hidden = !isSignup;
    confirmInput.required = isSignup;
    recaptchaWrap.hidden = !isSignup;
    forgotBtn.hidden = isSignup;

    if (isSignup) {
      title.textContent = 'Get Notified About New Games';
      sub.textContent = 'Create a free account and get an email every time Ash opens a new game or session.';
      submitBtn.textContent = 'Sign Up';
      modeToggle.textContent = 'Already have an account? Log in';
    } else {
      title.textContent = 'Log In';
      sub.textContent = 'Log back in to keep getting game alerts.';
      submitBtn.textContent = 'Log In';
      modeToggle.textContent = "Don't have an account? Sign up";
    }
    status.textContent = '';
  }

  // Ensures a subscriber record exists without ever stomping subscribedAt on
  // a repeat sign-in (Google can be used to log in again, not just sign up).
  async function ensureSubscribed(uid, email) {
    const ref = firebase.database().ref('subscribers/' + uid);
    const existing = await ref.once('value');
    if (!existing.exists()) {
      await ref.set({ email: email, subscribedAt: firebase.database.ServerValue.TIMESTAMP });
      return true;
    }
    return false;
  }

  googleBtn.addEventListener('click', async () => {
    if (typeof firebase === 'undefined' || !firebase.apps || !firebase.apps.length) {
      status.textContent = "Sign-up isn't available right now. Please try again in a moment.";
      status.className = 'modal-status modal-status-error';
      return;
    }
    googleBtn.disabled = true;
    status.textContent = 'Opening Google sign-in…';
    status.className = 'modal-status';
    try {
      const provider = new firebase.auth.GoogleAuthProvider();
      const cred = await firebase.auth().signInWithPopup(provider);
      const isNew = await ensureSubscribed(cred.user.uid, cred.user.email);
      if (isNew) sendWelcomeEmail(cred.user);
      status.textContent = "You're signed up! You'll get an email whenever a new game or session opens.";
      status.className = 'modal-status modal-status-success';
      setTimeout(closeModal, 1800);
    } catch (err) {
      status.textContent = err.message;
      status.className = 'modal-status modal-status-error';
    } finally {
      googleBtn.disabled = false;
    }
  });

  applyMode();

  logoutBtn.addEventListener('click', () => {
    if (typeof firebase !== 'undefined' && firebase.apps && firebase.apps.length) {
      firebase.auth().signOut();
    }
  });

  if (typeof firebase !== 'undefined' && firebase.apps && firebase.apps.length) {
    firebase.auth().onAuthStateChanged(applyAuthState);
  }

  let closeTimer = null;

  function openModal() {
    lastFocused = document.activeElement;
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    modal.hidden = false;
    document.body.classList.add('modal-open');
    // One forced layout read between un-hiding and adding .is-open, so the
    // browser commits the "just appeared" state before the class flips —
    // otherwise it skips straight to open with nothing to transition from.
    void modal.offsetHeight;
    modal.classList.add('is-open');
    if (!currentUser) emailInput.focus();
  }

  function closeModal() {
    modal.classList.remove('is-open');
    document.body.classList.remove('modal-open');
    if (lastFocused && typeof lastFocused.focus === 'function') lastFocused.focus();
    if (closeTimer) clearTimeout(closeTimer);
    closeTimer = setTimeout(() => { modal.hidden = true; closeTimer = null; }, 220);
  }

  triggers.forEach((el) => el.addEventListener('click', () => {
    const wanted = el.dataset.mode;
    if (wanted && wanted !== mode && !currentUser) {
      mode = wanted;
      applyMode();
    }
    openModal();
  }));
  closeEls.forEach((el) => el.addEventListener('click', closeModal));
  modal.addEventListener('click', (event) => {
    if (event.target === modal) closeModal();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !modal.hidden) closeModal();
  });

  modeToggle.addEventListener('click', () => {
    mode = mode === 'signup' ? 'login' : 'signup';
    applyMode();
  });

  // Firebase emails a secure link; the person opens it and chooses a new password.
  forgotBtn.addEventListener('click', async () => {
    const email = emailInput.value.trim();
    if (!email) {
      status.textContent = 'Type your email above first, then tap "Forgot your password?" again.';
      status.className = 'modal-status modal-status-error';
      emailInput.focus();
      return;
    }
    if (typeof firebase === 'undefined' || !firebase.apps || !firebase.apps.length) {
      status.textContent = "Password reset isn't available right now. Please try again in a moment.";
      status.className = 'modal-status modal-status-error';
      return;
    }
    forgotBtn.disabled = true;
    status.textContent = 'Sending…';
    status.className = 'modal-status';
    try {
      await firebase.auth().sendPasswordResetEmail(email);
    } catch (err) {
      // Same message whether or not the email has an account, so this cannot be used to find out who is signed up.
      if (err.code !== 'auth/user-not-found' && err.code !== 'auth/invalid-email') {
        status.textContent = err.message;
        status.className = 'modal-status modal-status-error';
        forgotBtn.disabled = false;
        return;
      }
    }
    status.textContent = 'If ' + email + ' has an account, a link to choose a new password is on its way. Check your Spam folder too.';
    status.className = 'modal-status modal-status-success';
    forgotBtn.disabled = false;
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();

    if (typeof firebase === 'undefined' || !firebase.apps || !firebase.apps.length) {
      status.textContent = "Sign-up isn't available right now. Please try again in a moment.";
      status.className = 'modal-status modal-status-error';
      return;
    }

    const email = emailInput.value.trim();
    const password = passwordInput.value;

    if (mode === 'signup' && password !== confirmInput.value) {
      status.textContent = "Those passwords don't match.";
      status.className = 'modal-status modal-status-error';
      return;
    }

    let recaptchaToken = null;
    if (mode === 'signup') {
      recaptchaToken = typeof grecaptcha !== 'undefined' ? grecaptcha.getResponse() : '';
      if (!recaptchaToken) {
        status.textContent = "Please check the box to confirm you're not a robot.";
        status.className = 'modal-status modal-status-error';
        return;
      }
    }

    submitBtn.disabled = true;
    status.textContent = 'Working…';
    status.className = 'modal-status';

    try {
      if (mode === 'signup') {
        const verifyResponse = await fetch(RECAPTCHA_VERIFY_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: recaptchaToken }),
        });
        const verifyData = await verifyResponse.json();
        if (!verifyData.success) {
          throw new Error("That robot check didn't go through. Please try again.");
        }

        const cred = await firebase.auth().createUserWithEmailAndPassword(email, password);
        await firebase.database().ref('subscribers/' + cred.user.uid).set({
          email: email,
          subscribedAt: firebase.database.ServerValue.TIMESTAMP,
        });
        sendWelcomeEmail(cred.user);
        status.textContent = "You're signed up! You'll get an email whenever a new game or session opens.";
        status.className = 'modal-status modal-status-success';
      } else {
        await firebase.auth().signInWithEmailAndPassword(email, password);
        status.textContent = "Welcome back! You're all set to get game alerts.";
        status.className = 'modal-status modal-status-success';
      }
      form.reset();
      setTimeout(closeModal, 1800);
    } catch (err) {
      status.textContent = err.message;
      status.className = 'modal-status modal-status-error';
    } finally {
      submitBtn.disabled = false;
      // The token is single-use either way, so the widget needs a fresh one
      // before the next attempt regardless of whether this one succeeded.
      if (mode === 'signup' && typeof grecaptcha !== 'undefined') grecaptcha.reset();
    }
  });
}

// Reviews players left from their profile page and chose to show on the website.
// They go at the front of the grid, so the newest is seen first. The written
// reviews already on the page are left exactly as they are.
const REVIEWS_URL = 'https://ash-tabletop-announcements.ash-tabletop.workers.dev/review/public';
// A Game Master's profile page (gm.html) names its Game Master in its address; every other page is Ash's.
function reviewsUrl() {
  const gm = document.body.getAttribute('data-gm-slug') || '';
  return gm && gm !== 'ash' ? REVIEWS_URL + '?gm=' + encodeURIComponent(gm) : REVIEWS_URL;
}
const REVIEW_TOKENS = {
  dragon: ['\u{1F409}', '#6b46c1'], wizard: ['\u{1F9D9}', '#2f5fa8'], dagger: ['\u{1F5E1}\uFE0F', '#8a3b3b'],
  elf: ['\u{1F9DD}', '#2f7a5a'], bat: ['\u{1F987}', '#4a3a6b'], dice: ['\u{1F3B2}', '#a8702f'],
};
// However many tags a player picked, a card only ever shows its best 3 \u2014 the
// rest stay on file (visible to the Game Master) but don't crowd the card.
const REVIEW_TAGS_SHOWN = 3;

function buildPlayerReviewCard(r) {
  const card = document.createElement('article');
  card.className = 'review-card';

  const head = document.createElement('div');
  head.className = 'review-head';

  let avatar;
  if (r.avatar) {
    avatar = document.createElement('img');
    avatar.className = 'review-avatar';
    avatar.src = r.avatar;
    avatar.alt = r.name;
    avatar.loading = 'lazy';
  } else {
    const t = REVIEW_TOKENS[r.token] || REVIEW_TOKENS.wizard;
    avatar = document.createElement('div');
    avatar.className = 'review-avatar review-avatar-initials review-avatar-token';
    avatar.style.background = t[1];
    avatar.textContent = t[0];
    avatar.setAttribute('aria-hidden', 'true');
  }
  head.appendChild(avatar);
  const who = document.createElement('div');
  who.className = 'review-who';
  const author = document.createElement('p');
  author.className = 'review-author';
  author.textContent = r.name;
  who.appendChild(author);

  const stars = document.createElement('div');
  stars.className = 'review-stars';
  stars.setAttribute('role', 'img');
  stars.setAttribute('aria-label', r.rating + ' out of 5 stars');
  for (let i = 1; i <= 5; i++) {
    const star = document.createElement('span');
    star.className = i <= r.rating ? 'on' : '';
    star.textContent = '\u2605';
    stars.appendChild(star);
  }
  who.appendChild(stars);
  head.appendChild(who);
  card.appendChild(head);

  // The qualities a player picked stay closed until tapped, so the card reads as a
  // quote first and a quick "what stood out" summary second, not a wall of chips.
  const tags = (r.tags || []).slice(0, REVIEW_TAGS_SHOWN);
  if (tags.length) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'review-toggle';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.innerHTML = '<span>What stood out</span>' +
      '<svg class="review-toggle-chevron" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">' +
      '<path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    card.appendChild(toggle);

    const tagsEl = document.createElement('p');
    tagsEl.className = 'review-tags';
    tagsEl.hidden = true;
    tags.forEach((t) => {
      const chip = document.createElement('span');
      chip.textContent = t;
      tagsEl.appendChild(chip);
    });
    card.appendChild(tagsEl);

    toggle.addEventListener('click', () => {
      const opening = tagsEl.hidden;
      tagsEl.hidden = !opening;
      toggle.setAttribute('aria-expanded', String(opening));
      toggle.classList.toggle('on', opening);
    });
  }

  if (r.comment) {
    const quote = document.createElement('p');
    quote.className = 'review-quote';
    quote.textContent = '"' + r.comment + '"';
    card.appendChild(quote);
  }

  if (r.sessions > 0) {
    const foot = document.createElement('div');
    foot.className = 'review-foot';
    card.dataset.sessions = String(r.sessions);
    const badge = document.createElement('span');
    badge.className = 'review-sessions';
    badge.innerHTML = '<svg class="icon icon-sm" aria-hidden="true"><use href="#icon-dice"/></svg><b></b> ' + (r.sessions === 1 ? 'session played' : 'sessions played');
    badge.querySelector('b').textContent = String(r.sessions);
    foot.appendChild(badge);
    card.appendChild(foot);
  }
  return card;
}

// A long review shows only its first part, with "..." to open the rest, so every card stays about the
// same size. The limit is where Alice's longest review gets cut: just before the part about not playing "perfectly".
const REVIEW_MAX_CHARS = 470;
function clampReviewQuote(quote) {
  const full = quote.textContent.trim();
  if (full.length <= REVIEW_MAX_CHARS + 25) return; // not worth hiding a few words
  let cut = full.slice(0, REVIEW_MAX_CHARS);
  cut = cut.slice(0, Math.max(cut.lastIndexOf(' '), 1)).replace(/[\s,;:.!?-]+$/, '');
  quote.dataset.full = full;
  quote.dataset.short = cut;
  drawReviewQuote(quote, false);
}
function drawReviewQuote(quote, open) {
  quote.textContent = '';
  quote.append(document.createTextNode(open ? quote.dataset.full + ' ' : quote.dataset.short));
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'review-more';
  btn.setAttribute('aria-expanded', String(open));
  btn.setAttribute('aria-label', open ? 'Show less of this review' : 'Read the full review');
  btn.textContent = open ? 'Show less' : '\u2026';
  quote.append(open ? '' : ' ', btn);
  quote.classList.toggle('is-open', open);
}

// A line of totals above the reviews: average stars, how many players wrote one, and how many
// sessions they have played between them. The rating and review count are the Game Master's official
// ones (/home/public, the same numbers the homepage and campaign pages show), because some players
// rate without showing their review here. The cards are only a fallback if that can't be reached.
function officialRating() {
  const slug = document.body.getAttribute('data-gm-slug') || 'ash';
  return fetch('https://ash-tabletop-announcements.ash-tabletop.workers.dev/home/public')
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => ((d && d.gms) || []).find((g) => g.slug === slug && g.rating) || null)
    .catch(() => null);
}
function renderReviewsSummary(track) {
  const section = track.closest('.reviews');
  const marquee = track.closest('.reviews-marquee');
  if (!section || !marquee || section.querySelector('.reviews-summary')) return;
  const cards = Array.from(track.querySelectorAll('.review-card'));
  if (!cards.length) return;
  const stars = cards.map((c) => c.querySelectorAll('.review-stars .on').length).filter((n) => n > 0);
  const avg = stars.length ? stars.reduce((a, b) => a + b, 0) / stars.length : 0;
  const sessions = cards.reduce((n, c) => n + (parseInt(c.dataset.sessions, 10) || 0), 0);
  const box = document.createElement('div');
  box.className = 'reviews-summary';
  const draw = (rating, count) => {
    const stats = [];
    if (rating) stats.push(['gold', rating.toFixed(1) + ' \u2605', 'average rating']);
    stats.push(['', String(count), count === 1 ? 'player review' : 'player reviews']);
    if (sessions) stats.push(['', sessions.toLocaleString(), 'sessions played together']);
    box.textContent = '';
    stats.forEach(([cls, big, small]) => {
      const item = document.createElement('div');
      item.className = 'rs-stat' + (cls ? ' ' + cls : '');
      const b = document.createElement('b');
      b.textContent = big;
      const sp = document.createElement('span');
      sp.textContent = small;
      item.append(b, sp);
      box.appendChild(item);
    });
  };
  // Takes up its space right away but stays unseen until the official numbers are in, so a
  // different rating never flashes first.
  draw(avg, cards.length);
  box.style.visibility = 'hidden';
  marquee.before(box);
  officialRating().then((gm) => {
    if (gm) draw(gm.rating, gm.reviews);
    box.style.visibility = '';
  });
}

// Fewer cards than this and a slow loop never really reads as "rotating" — they
// just sit in the static wrapped grid as before.
const REVIEWS_MARQUEE_MIN = 4;
const REVIEWS_MARQUEE_PX_PER_S = 40;

// Runs the actual scrolling (track.scrollLeft), not a CSS transform, specifically so a
// finger or a mouse can still grab the row and drag it — a transform-only marquee looks
// identical but has nothing a touch or a click can take hold of.
function setupReviewsMarquee(track) {
  const marquee = track.closest('.reviews-marquee');
  const cards = Array.from(track.children);
  if (!marquee || cards.length < REVIEWS_MARQUEE_MIN) return;
  // A silent copy of the same cards on BOTH sides of the real ones, so dragging either
  // direction by hand always has more of the same loop waiting, never a dead end. Neither
  // copy is reachable by keyboard or a screen reader.
  function cloneSet() {
    return cards.map((card) => {
      const clone = card.cloneNode(true);
      clone.setAttribute('aria-hidden', 'true');
      clone.querySelectorAll('button, a').forEach((el) => { el.tabIndex = -1; });
      return clone;
    });
  }
  // prepend/append (not a loop of insertBefore(firstChild)) so each copy keeps the
  // real cards' own order — inserting one at a time before firstChild reverses it,
  // which put the end of one copy and the start of the next right next to each
  // other showing the same reviewer twice in a row with no scrolling needed at all.
  track.prepend(...cloneSet());
  track.append(...cloneSet());
  track.classList.add('reviews-track-scroll');
  marquee.classList.add('reviews-marquee-scroll');
  const setWidth = track.scrollWidth / 3; // one copy's worth; the clones mirror it exactly
  track.scrollLeft = setWidth; // start on the real, middle copy

  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let paused = false;
  let resumeTimer = null;
  const pause = () => { paused = true; clearTimeout(resumeTimer); };
  const resumeSoon = () => { resumeTimer = setTimeout(() => { paused = false; }, 2500); };
  track.addEventListener('pointerdown', pause);
  track.addEventListener('pointerup', resumeSoon);
  track.addEventListener('pointercancel', resumeSoon);
  track.addEventListener('touchstart', pause, { passive: true });
  track.addEventListener('touchend', resumeSoon, { passive: true });
  track.addEventListener('wheel', () => { pause(); resumeSoon(); }, { passive: true });
  track.addEventListener('mouseenter', pause);
  track.addEventListener('mouseleave', () => { if (!resumeTimer) paused = false; });

  // A finger scrolls the row natively (overflow-x does that for free). A mouse has no
  // native click-and-drag for horizontal scroll, so that part is done by hand here.
  let dragging = false, grabbed = false, dragStartX = 0, dragStartScroll = 0;
  track.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse') return;
    dragging = true;
    grabbed = false;
    dragStartX = e.clientX;
    dragStartScroll = track.scrollLeft;
  });
  track.addEventListener('pointermove', (e) => {
    if (!dragging || e.pointerType !== 'mouse') return;
    if (!grabbed) {
      if (Math.abs(e.clientX - dragStartX) < 5) return;
      grabbed = true;
      track.setPointerCapture(e.pointerId);
      track.classList.add('is-dragging');
    }
    track.scrollLeft = dragStartScroll - (e.clientX - dragStartX);
  });
  const stopDrag = () => { dragging = false; grabbed = false; track.classList.remove('is-dragging'); };
  track.addEventListener('pointerup', stopDrag);
  track.addEventListener('pointercancel', stopDrag);

  // The actual loop: drift too far into either silent copy (from a drag, a swipe, the
  // wheel, or the automatic scroll below) and the position quietly jumps back by one
  // copy's width. Invisible, since that's exactly where the same cards already are —
  // and it applies no matter what moved scrollLeft, so neither direction ever runs out.
  track.addEventListener('scroll', () => {
    if (track.scrollLeft < setWidth * 0.5) {
      track.scrollLeft += setWidth;
      if (dragging) dragStartScroll += setWidth;
    } else if (track.scrollLeft > setWidth * 1.5) {
      track.scrollLeft -= setWidth;
      if (dragging) dragStartScroll -= setWidth;
    }
  }, { passive: true });

  if (reduceMotion) return; // still fully scrollable by hand, just nothing moves on its own

  let last = null;
  function tick(ts) {
    if (last == null) last = ts;
    const dt = ts - last;
    last = ts;
    if (!paused && track.isConnected) track.scrollLeft += (REVIEWS_MARQUEE_PX_PER_S * dt) / 1000;
    if (track.isConnected) requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}

async function loadPlayerReviews() {
  const track = document.querySelector('.reviews-track');
  if (!track) return;
  try {
    const res = await fetch(reviewsUrl());
    if (res.ok) {
      const data = await res.json();
      if (data.reviews && data.reviews.length) {
        const firstReal = track.querySelector('.review-card');
        if (!firstReal) {
          data.reviews.forEach((r) => track.appendChild(buildPlayerReviewCard(r)));
        } else {
          data.reviews.forEach((r) => track.insertBefore(buildPlayerReviewCard(r), firstReal));
        }
      }
    }
  } catch (err) { /* the written reviews stay as they are */ }
  if (track.querySelector('.review-card')) {
    const section = track.closest('.reviews');
    if (section) section.hidden = false;
    track.querySelectorAll('.review-quote').forEach(clampReviewQuote);
    // one listener on the row also covers the looping copies of each card
    track.addEventListener('click', (e) => {
      const btn = e.target.closest('.review-more');
      if (!btn) return;
      const quote = btn.closest('.review-quote');
      drawReviewQuote(quote, !quote.classList.contains('is-open'));
    });
    renderReviewsSummary(track);
    setupReviewsMarquee(track);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  renderSessionChips();
  setupNavToggle();
  setupSessionButtons();
  setupClickableCards();
  setupEmailModal();
  setupPaypalModal();
  setupSignupModal();
  loadPlayerReviews();
});

