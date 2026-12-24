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
# The list and the worker live in the repo, not in the directory being scanned: the deploy runs this
# gate against a built copy of the site (a temp dir), where neither file exists. Resolving them
# against the scanned root would find nothing and pass on an empty list - a gate that looks green
# because it read no rules.
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXEMPT_FILE = os.path.join(REPO, 'scripts', 'analytics-exempt.txt')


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
        print(f'EXEMPT-FILE-MISSING {EXEMPT_FILE}')
        out['__missing__'] = None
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
WORKER = os.path.join(REPO, '_worker.js')
if not os.path.exists(WORKER):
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

# An entry may name a served URL instead of a file: /signup and /withdraw are rendered by _worker.js
# and have no HTML file anywhere. For those the check is the route itself: the path must exist in the
# worker, and the function that renders it must opt out of analytics. An entry naming a path the
# worker does not serve is a stale line, and a stale line is worse than no line: it looks answered.
route_bad = []
route_ok = []
url_entries = [k for k in exempt if k.startswith('/')]
worker_src = open(WORKER, encoding='utf-8').read() if os.path.exists(WORKER) else ''
for path in url_entries:
    if not worker_src:
        route_bad.append(f'{path}: no {os.path.basename(WORKER)} to check the route against')
        continue
    # the route can be a one-liner (`return html(fn(`) or a block that builds the data first, so the
    # function is looked for inside the route's own block, not on its first line
    m = re.search(r'path === ["\']' + re.escape(path) + r'["\']', worker_src)
    if not m:
        route_bad.append(f'{path}: _worker.js serves no route for this path')
        continue
    # one-liner route (`if (path === "/signup") return html(signupPage(...));`) or a block that
    # builds the data first (`if (path === "/withdraw") { ... return html(withdrawPage(...)); }`)
    stmt_end = worker_src.find(';', m.end())
    brace = worker_src.find('{', m.end())
    if brace != -1 and (stmt_end == -1 or brace < stmt_end):
        depth, j = 0, brace
        while j < len(worker_src):
            if worker_src[j] == '{':
                depth += 1
            elif worker_src[j] == '}':
                depth -= 1
                if depth == 0:
                    break
            j += 1
        block = worker_src[brace:j + 1]
    else:
        block = worker_src[m.end():stmt_end + 1 if stmt_end != -1 else m.end() + 400]
    fm = re.search(r'html\(\s*(\w+)\(', block)
    if not fm:
        route_bad.append(f'{path}: the route renders no html() screen')
        continue
    fn = fm.group(1)
    i = worker_src.find('function ' + fn + '(')
    if i < 0:
        route_bad.append(f'{path}: renders {fn}(), which is not defined in _worker.js')
        continue
    start = worker_src.index('{', i)
    depth, j = 0, start
    while j < len(worker_src):
        if worker_src[j] == '{':
            depth += 1
        elif worker_src[j] == '}':
            depth -= 1
            if depth == 0:
                break
        j += 1
    if 'analytics: false' not in worker_src[start:j + 1]:
        route_bad.append(f'{path}: {fn}() renders it WITH analytics on')
        continue
    route_ok.append(f'{path} -> {fn}() analytics:false')

bad = raw + multi + nocookie + missing + exempt_with_beacon + exempt_no_reason + worker_bad + route_bad
print(f'files={len(files)} fragments={fragments} pages={len(files)-fragments} guarded={guarded} raw={len(raw)} multi={len(multi)} nocookie={len(nocookie)} missing={len(missing)} exempt={len(exempt)} exempt_urls={len(url_entries)} exempt_with_beacon={len(exempt_with_beacon)} exempt_no_reason={len(exempt_no_reason)} route_stale={len(route_bad)}')
for label, lst in (('RAW', raw), ('MULTI', multi), ('NOCOOKIE', nocookie), ('MISSING', missing), ('EXEMPT-BUT-HAS-BEACON', exempt_with_beacon), ('EXEMPT-NO-REASON', exempt_no_reason)):
    for p in lst[:5]:
        print(' ', label, p)
for b in worker_bad[:5]:
    print('  WORKER', b)
for r in route_ok:
    print('  ROUTE-OK', r)
for b in route_bad[:5]:
    print('  ROUTE-STALE', b)
sys.exit(1 if bad else 0)
