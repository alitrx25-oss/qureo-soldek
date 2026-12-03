/* theme.js — QUREO v3 · saved theme before first paint + sticky glass topbar.
   External file only: the site CSP allows 'self' scripts (no inline JS). */
(function () {
  'use strict';
  var KEY = 'q-theme';
  try {
    var saved = localStorage.getItem(KEY);
    if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
  } catch (e) { /* private mode: keep the default dark theme */ }

  function bind() {
    var btn = document.querySelector('.theme-toggle');
    if (btn) {
      btn.setAttribute('aria-label', 'تبديل الوضع الليلي / النهاري');
      btn.addEventListener('click', function () {
        var root = document.documentElement;
        var next = root.dataset.theme === 'light' ? 'dark' : 'light';
        root.dataset.theme = next;
        try { localStorage.setItem(KEY, next); } catch (e) {}
      });
    }

    var wrap = document.querySelector('.topbar-wrap');
    if (wrap) {
      var onScroll = function () { wrap.classList.toggle('stuck', window.scrollY > 8); };
      window.addEventListener('scroll', onScroll, { passive: true });
      onScroll();
    }

    /* NOTE: no scroll-reveal here on purpose — entrance animation is pure CSS
       so content can never stay invisible in an in-app webview. */
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
