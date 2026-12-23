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
EXEMPT_FILE = 'scripts/analytics-exempt.txt'


def load_exempt():
    """مسار -> سبب. صفحة مستثناة معناها: ممنوع يبقى فيها بيكن أصلاً."""
    out = {}
    try:
        for raw in open(EXEMPT_FILE, encoding='utf-8'):
            line = raw.strip()
            if not line or line.startswith('#'):
                continue
            parts = line.split('\t')
            if len(parts) < 2 or not parts[1].strip():
                print(f'EXEMPT-WITHOUT-REASON {parts[0]}')
                out[parts[0]] = None
                continue
            out[parts[0].strip()] = parts[1].strip()
    except FileNotFoundError:
        pass
    return out
RAW = re.compile(r'<script[^>]*src=[\'"]https://static\.cloudflareinsights\.com/beacon\.min\.js', re.S)

exempt = load_exempt()
files = [p for p in glob.glob('**/*.html', recursive=True) if not p.startswith('.git')]
raw, multi, nocookie, missing, guarded, fragments = [], [], [], [], 0, 0
exempt_with_beacon, exempt_no_reason, seen_exempt = [], [k for k, v in exempt.items() if v is None], set()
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
    rel = p[2:] if p.startswith('./') else p
    is_exempt = rel in exempt or rel.rstrip('/') + '/index.html' in exempt
    if is_exempt:
        seen_exempt.add(rel)
        if n_mark or RAW.search(s):
            exempt_with_beacon.append(p)
        continue
    if n_mark == 0:
        missing.append(p)
    if n_mark == 1:
        guarded += 1
        seg = s[s.index(MARK):s.index(MARK) + 900]
        if '_ops' not in seg:
            nocookie.append(p)

# شاشات التطبيق اللي بيبنيها _worker.js: صفحات الاعتماد والسحب ممنوع يبقى فيها بيكن.
worker_bad = []
WORKER = '_worker.js'
CREDENTIAL_SCREENS = ('function signupPage', 'function verifyPage', 'function verifyNotice', 'function withdrawPage')
if os.path.exists(WORKER):
    src = open(WORKER, encoding='utf-8').read()
    for fn in CREDENTIAL_SCREENS:
        i = src.find(fn)
        if i < 0:
            worker_bad.append(f'{fn} not found in {WORKER}')
            continue
        start = src.index('{', i)
        depth, j = 0, start
        while j < len(src):
            if src[j] == '{':
                depth += 1
            elif src[j] == '}':
                depth -= 1
                if depth == 0:
                    break
            j += 1
        body = src[start:j + 1]
        if 'analytics: false' not in body:
            worker_bad.append(f'{fn}: no analytics: false')

bad = raw + multi + nocookie + missing + exempt_with_beacon + exempt_no_reason + worker_bad
print(f'files={len(files)} fragments={fragments} pages={len(files)-fragments} guarded={guarded} raw={len(raw)} multi={len(multi)} nocookie={len(nocookie)} missing={len(missing)} exempt={len(exempt)} exempt_with_beacon={len(exempt_with_beacon)} exempt_no_reason={len(exempt_no_reason)}')
for label, lst in (('RAW', raw), ('MULTI', multi), ('NOCOOKIE', nocookie), ('MISSING', missing), ('EXEMPT-BUT-HAS-BEACON', exempt_with_beacon), ('EXEMPT-NO-REASON', exempt_no_reason)):
    for p in lst[:5]:
        print(' ', label, p)
for b in worker_bad[:5]:
    print('  WORKER', b)
sys.exit(1 if bad else 0)
