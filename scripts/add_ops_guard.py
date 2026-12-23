#!/usr/bin/env python3
"""يستبدل سكريبت البيكن (بأي شكل) في كل صفحة HTML بحمّال محروس بكوكي،
وبيضيف الحمّال لأي صفحة مفيهاش بيكن أصلاً.

السبب: زياراتنا إحنا (متصفحات الفحص) بتتحسب زوار حقيقيين في Web Analytics.
امتحاناتي ويلا روسي عندهم الحارس ده؛ مينتكاش كان من غير حارس خالص، فكل فتحة
من متصفح من بتوعنا بتتسجل زيارة.

العلامة: `?ops=1` في الرابط بيحط الكوكي، فمتصفحنا يتعلّم مرة واحدة.

    python3 scripts/add_ops_guard.py [--dry]
"""
import glob, os, re, sys

TOKEN = 'cc17feb7e5a2454683400b998316a971'
MARK = '<!-- analytics (guarded) -->'
GUARD = MARK + """
<script>
(function () {
  try {
    if (/(?:^|;\\s*)(?:mk_ops|emt_ops|yr_ops)=1(?:;|$)/.test(document.cookie)) return;
    if (/[?&]ops=1(?:&|$)/.test(location.search)) {
      document.cookie = 'mk_ops=1;path=/;max-age=31536000;samesite=lax';
      return;
    }
  } catch (e) { /* كوكيز مقفولة: نعدّ عادي */ }
  var s = document.createElement('script');
  s.src = 'https://static.cloudflareinsights.com/beacon.min.js';
  s.setAttribute('data-cf-beacon', '{"token": "%s"}');
  s.defer = true;
  document.head.appendChild(s);
})();
</script>
""" % TOKEN

TAG = re.compile(r'<script[^>]*src=[\'"]https://static\.cloudflareinsights\.com/beacon\.min\.js[^\'"]*[\'"][^>]*>\s*</script>\s*', re.S)


def main(dry):
    files = [p for p in glob.glob('**/*.html', recursive=True) if not p.startswith('.git')]
    replaced, added, already, nohead = 0, 0, 0, []
    for p in files:
        s = open(p, encoding='utf-8').read()
        if MARK in s:
            already += 1
            continue
        new, n = TAG.subn('', s)
        if '</head>' not in new:
            nohead.append(p)
            continue
        new = new.replace('</head>', GUARD + '</head>', 1)
        if not dry:
            open(p, 'w', encoding='utf-8').write(new)
        if n:
            replaced += 1
        else:
            added += 1
    print(f'files={len(files)} replaced={replaced} added={added} already={already} no_head={len(nohead)} dry={dry}')
    for p in nohead[:5]:
        print(' NO-HEAD', p)


if __name__ == '__main__':
    main('--dry' in sys.argv)
