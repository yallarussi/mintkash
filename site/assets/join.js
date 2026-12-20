/* MintKash — quiet motion. No dependencies. */
(function () {
  'use strict';
  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- sticky header hairline ---------- */
  var head = document.getElementById('siteHead');
  if (head) {
    var onScroll = function () { head.classList.toggle('is-stuck', window.scrollY > 4); };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
  }

  /* ---------- quiet reveal + progress ring, once ---------- */
  var revealables = document.querySelectorAll('[data-reveal], .ring-card');
  if (!('IntersectionObserver' in window) || reduce) {
    Array.prototype.forEach.call(revealables, function (el) { el.classList.add('is-in'); });
    var bars = document.querySelectorAll('.ring .bar');
    Array.prototype.forEach.call(bars, function (b) {
      var v = parseFloat(b.getAttribute('data-value')) || 0;
      b.style.strokeDashoffset = (339.3 * (1 - v)).toFixed(1);
    });
  } else {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        var el = entry.target;
        el.classList.add('is-in');
        var bar = el.querySelector ? el.querySelector('.ring .bar') : null;
        if (bar) {
          var v = parseFloat(bar.getAttribute('data-value')) || 0;
          requestAnimationFrame(function () {
            bar.style.strokeDashoffset = (339.3 * (1 - v)).toFixed(1);
          });
        }
        var counter = el.querySelector ? el.querySelector('[data-count]') : null;
        if (counter) {
          var target = parseInt(counter.getAttribute('data-count'), 10) || 0;
          var t0 = performance.now();
          var tick = function (now) {
            var p = Math.min(1, (now - t0) / 320);
            counter.textContent = Math.round(target * p);
            if (p < 1) requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }
        io.unobserve(el);
      });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.15 });
    Array.prototype.forEach.call(revealables, function (el) { io.observe(el); });
  }
})();
