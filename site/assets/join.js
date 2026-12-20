/* MintKash — waitlist + quiet motion. No dependencies. */
(function () {
  'use strict';
  var API = 'https://mintkash-waitlist.pages.dev/api/waitlist';
  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- sticky header hairline ---------- */
  var head = document.getElementById('siteHead');
  if (head) {
    var onScroll = function () { head.classList.toggle('is-stuck', window.scrollY > 4); };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
  }

  /* ---------- waitlist forms ---------- */
  function digits(v) { return String(v || '').replace(/[^0-9]/g, ''); }
  function normalize(raw) {
    var p = digits(raw);
    if (p.indexOf('0020') === 0) p = p.slice(4);
    if (p.indexOf('20') === 0 && p.length === 12) p = p.slice(2);
    if (p.charAt(0) === '0') p = p.slice(1);
    return /^1[0125][0-9]{8}$/.test(p) ? p : null;
  }

  Array.prototype.forEach.call(document.querySelectorAll('form[data-waitlist]'), function (form) {
    var card = form.closest('.join-card') || form.parentNode;
    var phone = form.querySelector('input[type=tel]');
    var email = form.querySelector('input[type=email]');
    var emailWrap = form.querySelector('.opt-email');
    var revealBtn = form.querySelector('.reveal-email');
    var hp = form.querySelector('input[name=hp]');
    var btn = form.querySelector('button[type=submit]');
    var okBox = card.querySelector('.msg-ok');
    var errBox = card.querySelector('.msg-err');
    var ar = document.documentElement.lang === 'ar';

    var T = ar ? {
      bad: 'الرقم مش مظبوط. اكتب رقم موبايل مصري من غير كود الدولة، زي 1012345678.',
      badEmail: 'الإيميل مش مظبوط. صحّحه أو سيبه فاضي.',
      sending: 'بنسجّل…',
      ok: 'تم. رقمك محفوظ، وهنبلّغك أول ما التسجيل يفتح.',
      dup: 'الرقم ده مسجّل معانا أصلًا. هنبلّغك أول ما التسجيل يفتح.',
      fail: 'حصلت مشكلة عندنا. جرّب تاني بعد شوية.',
      net: 'مفيش اتصال. اتأكد من النت وجرّب تاني.'
    } : {
      bad: 'That number looks off. Enter an Egyptian mobile number without the country code, like 1012345678.',
      badEmail: 'That email looks off. Fix it or leave it empty.',
      sending: 'Saving…',
      ok: 'Done. Your number is saved and we will message you when registration opens.',
      dup: 'That number is already on the list. We will message you when registration opens.',
      fail: 'Something went wrong on our side. Try again in a moment.',
      net: 'No connection. Check your internet and try again.'
    };

    function showErr(t) {
      if (!errBox) return;
      errBox.textContent = t;
      errBox.hidden = false;
    }
    function clearErr() { if (errBox) { errBox.hidden = true; errBox.textContent = ''; } }

    if (revealBtn && emailWrap) {
      revealBtn.addEventListener('click', function () {
        emailWrap.hidden = false;
        revealBtn.hidden = true;
        if (email) email.focus();
      });
    }

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      clearErr();
      var local = normalize(phone && phone.value);
      if (!local) {
        showErr(T.bad);
        if (phone) phone.focus();
        return;
      }
      var mail = (email && email.value ? email.value : '').trim();
      if (mail && !/^[^@\s]+@[^@\s]+\.[a-zA-Z]{2,}$/.test(mail)) {
        showErr(T.badEmail);
        if (email) email.focus();
        return;
      }
      var old = btn.textContent;
      btn.disabled = true;
      btn.textContent = T.sending;
      fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          phone: '+20' + local,
          email: mail,
          source: form.getAttribute('data-source') || 'mintkash',
          page: location.pathname,
          ref: (new URLSearchParams(location.search).get('ref') || document.referrer || ''),
          hp: hp ? hp.value : ''
        })
      }).then(function (r) { return r.json(); }).then(function (d) {
        if (d && d.ok) {
          if (okBox) {
            okBox.innerHTML = '<strong>' + (d.duplicate ? T.dup : T.ok) + '</strong>' +
              '<span dir="ltr">0' + local + '</span>';
            okBox.hidden = false;
            okBox.setAttribute('tabindex', '-1');
            okBox.focus();
          }
          form.hidden = true;
        } else if (d && d.error === 'phone') {
          showErr(T.bad);
        } else if (d && d.error === 'email') {
          showErr(T.badEmail);
        } else {
          showErr(T.fail);
        }
      }).catch(function () {
        showErr(T.net);
      }).then(function () {
        btn.disabled = false;
        btn.textContent = old;
      });
    });
  });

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
