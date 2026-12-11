// The site-wide footer: one copy here, drawn into every page's <footer class="site-footer">.
// Links are built from this file's own address, so they work the same from the top-level
// pages and from the campaign pages inside blog/. If this file ever fails to load, the page
// keeps the simple copyright line already written in its footer.
(function () {
  var me = document.currentScript;
  var base = me ? me.src.replace(/[^/]*$/, '') : '';

  function url(path) { return base + path; }

  var COLUMNS = [
    ['Play', [
      ['Browse games', 'index.html#tables'],
      ['Game Masters', 'gms.html'],
      ["Ash's campaigns", 'ash.html#campaigns'],
      ['How it works', 'index.html#how'],
      ['Player reviews', 'ash.html#reviews']
    ]],
    ['Players', [
      ['My profile', 'profile.html'],
      ['My schedule', 'profile.html#me-schedule'],
      ['Leave a review', 'review.html']
    ]],
    ['Game Masters', [
      ['Run your games here', 'apply.html'],
      ['Apply to be a GM', 'apply.html#ap-form'],
      ['GM agreement', 'dm-agreement.html']
    ]],
    ['Help & policies', [
      ['Contact us', 'ash.html#contact', 'sf-contact'],
      ['How payments work', 'terms.html#charges'],
      ['Skipping a session', 'terms.html#skipping'],
      ['Refund policy', 'terms.html#refunds'],
      ['Privacy policy', 'terms.html#privacy'],
      ['Terms of service', 'terms.html']
    ]]
  ];

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function draw(footer) {
    var here = window.location.pathname.replace(/\/$/, '/index.html');
    var cols = COLUMNS.map(function (col) {
      var items = col[1].map(function (link) {
        var href = url(link[1]);
        var a = document.createElement('a');
        a.href = href;
        // the page you're on is marked, but only for whole pages, not a section of one
        var current = link[1].indexOf('#') === -1 && a.pathname === here;
        return '<li><a href="' + esc(href) + '"' + (link[2] ? ' class="' + link[2] + '"' : '') + (current ? ' aria-current="page"' : '') + '>' + esc(link[0]) + '</a></li>';
      }).join('');
      return '<div class="sf-col"><h2>' + esc(col[0]) + '</h2><ul>' + items + '</ul></div>';
    }).join('');

    footer.classList.add('sf');
    footer.innerHTML =
      '<div class="sf-inner">' +
        '<div class="sf-top">' +
          '<div class="sf-brand">' +
            '<a class="sf-logo" href="' + esc(url('index.html')) + '"><img src="' + esc(url('medie/ash-token.png')) + '" alt="" width="44" height="44" loading="lazy"><span>Ash Tabletop</span></a>' +
            '<p class="sf-tag">Paid D&amp;D tables run by real Game Masters. Find your table, save a card once, and only pay for the sessions you play.</p>' +
            '<div class="sf-cta">' +
              '<a class="sf-btn sf-btn-gold" href="' + esc(url('index.html#tables')) + '">Find a game</a>' +
              '<a class="sf-btn" href="' + esc(url('apply.html')) + '">Run games with us</a>' +
            '</div>' +
          '</div>' +
          '<nav class="sf-cols" aria-label="Footer">' + cols + '</nav>' +
        '</div>' +
        '<div class="sf-bottom">' +
          '<p>&copy; ' + new Date().getFullYear() + ' Ash Tabletop. Roll for initiative.</p>' +
          '<p class="sf-note">Not affiliated with or endorsed by Wizards of the Coast.</p>' +
          '<button type="button" class="sf-up">Back to top <span aria-hidden="true">&uarr;</span></button>' +
        '</div>' +
      '</div>';

    // "Contact us" opens the message form right here on pages that have one, and otherwise
    // goes to the contact section on Ash's page, which always has it.
    footer.addEventListener('click', function (e) {
      if (e.target.closest('.sf-contact') && typeof window.AshOpenEmailForm === 'function') {
        e.preventDefault();
        window.AshOpenEmailForm();
      }
      if (e.target.closest('.sf-up')) {
        window.scrollTo({ top: 0, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      }
    });
  }

  function run() {
    var footer = document.querySelector('footer.site-footer');
    if (footer && !footer.classList.contains('sf')) draw(footer);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
  else run();
})();
