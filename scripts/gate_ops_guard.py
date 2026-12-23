#!/usr/bin/env python3
"""بوابة: كل صفحة HTML لازم يبقى فيها حمّال بيكن محروس واحد بالظبط.

تفشل لو:
- صفحة فيها سكريبت beacon.min.js خام (يعني زياراتنا هتتحسب)
- صفحة فيها أكتر من حمّال محروس (البيكن هيتحمّل مرتين)
- الحمّال مفيهوش شرط الكوكي
- صفحة من غير حمّال خالص (زياراتها مش بتتعد أصلاً، وزياراتنا بتتعد)

    python3 scripts/gate_ops_guard.py [root]
"""
import glob, os, re, sys

ROOT = sys.argv[1] if len(sys.argv) > 1 and not sys.argv[1].startswith('-') else '.'
os.chdir(ROOT)

MARK = '<!-- analytics (guarded) -->'
RAW = re.compile(r'<script[^>]*src=[\'"]https://static\.cloudflareinsights\.com/beacon\.min\.js', re.S)

files = [p for p in glob.glob('**/*.html', recursive=True) if not p.startswith('.git')]
raw, multi, nocookie, missing, guarded, fragments = [], [], [], [], 0, 0
for p in files:
    s = open(p, encoding='utf-8').read()
    if '</head>' not in s:      # قطعة HTML مش صفحة كاملة: مالهاش رأس تحمل فيه سكربت
        fragments += 1
        continue
    n_mark = s.count(MARK)
    if RAW.search(s):
        raw.append(p)
    if n_mark > 1:
        multi.append(p)
    if n_mark == 0:
        missing.append(p)
    if n_mark == 1:
        guarded += 1
        seg = s[s.index(MARK):s.index(MARK) + 900]
        if '_ops' not in seg:
            nocookie.append(p)

bad = raw + multi + nocookie + missing
print(f'files={len(files)} fragments={fragments} pages={len(files)-fragments} guarded={guarded} raw={len(raw)} multi={len(multi)} nocookie={len(nocookie)} missing={len(missing)}')
for label, lst in (('RAW', raw), ('MULTI', multi), ('NOCOOKIE', nocookie), ('MISSING', missing)):
    for p in lst[:5]:
        print(' ', label, p)
sys.exit(1 if bad else 0)
