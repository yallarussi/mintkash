#!/usr/bin/env python3
"""Put a banner ad unit into the emtehanaty / yallarussi pages, check it is there, or take it out.

Copied from yallarussi/ops scripts/ad-slot.py (commit a045e40) so the mintkash gate carries its own
copy of the check it runs. Keep the two in step; the ops copy is the source.


Banner and native only. No popunder, ever: it risks the AdSense appeal and it breaks the rule
that nothing sits between a reader and the drill.

    python3 scripts/ad-slot.py apply  <site-dir> --key <adsterra-key> [--insert-if-missing]
    python3 scripts/ad-slot.py check  <site-dir> [--key <adsterra-key>]   # exit 1 if a page lacks it
    python3 scripts/ad-slot.py revert <site-dir> --key <adsterra-key>

`apply` fills the existing `.ad-inner` slot when the page has one, and with `--insert-if-missing`
adds the slot markup before </main> on pages that lost it (this is what the emtehanaty rebuild did).
`check` is the regression test: a page that should carry a slot and does not makes it exit 1.
"""
import argparse, os, re, sys

SLOT_OPEN = '<div class="ad-slot"><div class="ad-inner">'
SLOT_COMMENT = ('<!-- ADSTERRA-SLOT: paste the atOptions script and the bauval src script here, '
                'nothing else -->')
CSS_LINE = ('.ad-inner:not(:has(iframe)) { background: #f7f7f7; border: 1px solid #ececec; '
            'border-radius: 8px; }')
CSS_ANCHOR = re.compile(r'^\.ad-inner\{[^}]*\}\s*$', re.M)


def block(key, width=300, height=250):
    return ('<script>\n'
            f"  atOptions = {{ 'key' : '{key}', 'format' : 'iframe', 'height' : {height}, "
            f"'width' : {width}, 'params' : {{}} }};\n"
            '</script>\n'
            f'<script data-cfasync="false" src="https://bauval.org/22/{key}"></script>')


EXCLUDE = []


def pages(root):
    for base, dirs, files in os.walk(root):
        for f in files:
            if not f.endswith('.html'):
                continue
            rel = os.path.relpath(os.path.join(base, f), root).replace(os.sep, '/')
            if any(rel == x or rel.startswith(x + '/') for x in EXCLUDE):
                continue
            yield os.path.join(base, f)


def stylesheets(root):
    for base, dirs, files in os.walk(root):
        for f in files:
            if f.endswith('.css'):
                yield os.path.join(base, f)


def has_loader(s, key):
    return f'bauval.org/22/{key}' in s


def apply(root, key, insert_if_missing, width=300, height=250):
    filled = already = inserted = missing = 0
    for p in pages(root):
        s = open(p, encoding='utf-8', errors='replace').read()
        if has_loader(s, key):
            already += 1
            continue
        m = re.search(r'<div class="ad-inner">\s*(<!--.*?-->)?\s*</div>', s, re.S)
        if m:
            s = s[:m.start()] + '<div class="ad-inner">' + block(key, width, height) + '</div>' + s[m.end():]
            filled += 1
        elif insert_if_missing and '</main>' in s:
            slot = (SLOT_OPEN + block(key, width, height) + '</div></div>')
            s = s.replace('</main>', slot + '\n</main>', 1)
            inserted += 1
        else:
            missing += 1
            continue
        open(p, 'w', encoding='utf-8').write(s)
    css_done = 0
    for c in stylesheets(root):
        s = open(c, encoding='utf-8', errors='replace').read()
        if CSS_LINE in s:
            continue
        m = CSS_ANCHOR.search(s)
        if m:
            open(c, 'w', encoding='utf-8').write(s[:m.end()] + '\n' + CSS_LINE + s[m.end():])
            css_done += 1
    print(f'filled existing slot: {filled}  inserted missing slot: {inserted}  '
          f'already had it: {already}  no </main> to use: {missing}  css updated: {css_done}')


def revert(root, key):
    removed = untouched = 0
    pat = re.compile(r'<div class="ad-slot"><div class="ad-inner"><script>\s*atOptions[\s\S]*?'
                     + re.escape(f'bauval.org/22/{key}') + r'"></script></div></div>\s*', re.S)
    pat2 = re.compile(r'<div class="ad-inner"><script>\s*atOptions[\s\S]*?'
                      + re.escape(f'bauval.org/22/{key}') + r'"></script></div>', re.S)
    for p in pages(root):
        s = open(p, encoding='utf-8', errors='replace').read()
        if not has_loader(s, key):
            untouched += 1
            continue
        s2 = pat.sub('', s)
        s2 = pat2.sub('<div class="ad-inner">' + SLOT_COMMENT + '</div>', s2)
        open(p, 'w', encoding='utf-8').write(s2)
        removed += 1
    css_done = 0
    for c in stylesheets(root):
        s = open(c, encoding='utf-8', errors='replace').read()
        if CSS_LINE in s:
            open(c, 'w', encoding='utf-8').write(s.replace('\n' + CSS_LINE, ''))
            css_done += 1
    print(f'reverted: {removed}  untouched: {untouched}  css cleaned: {css_done}')


def check(root, key):
    total = with_loader = multi = 0
    missing = []
    for p in pages(root):
        total += 1
        s = open(p, encoding='utf-8', errors='replace').read()
        n = s.count(f'bauval.org/22/{key}')
        if n:
            with_loader += 1
            if n > 1:
                multi += 1
        else:
            missing.append(os.path.relpath(p, root))
    print(f'pages: {total}  with the ad unit: {with_loader}  missing: {len(missing)}  '
          f'pages with more than one unit: {multi}')
    for m in missing[:10]:
        print('   missing:', m)
    if multi:
        print('FAIL: atOptions is a global, more than one unit on a page breaks both')
        return 1
    if missing:
        print('FAIL: pages that should carry the unit do not')
        return 1
    print('OK: every page carries exactly one unit')
    return 0


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('action', choices=['apply', 'revert', 'check'])
    ap.add_argument('root')
    ap.add_argument('--key', required=True)
    ap.add_argument('--insert-if-missing', action='store_true')
    ap.add_argument('--width', type=int, default=300,
                    help='banner width from the Adsterra unit (320 for mintkash)')
    ap.add_argument('--height', type=int, default=250,
                    help='banner height from the Adsterra unit (50 for mintkash)')
    ap.add_argument('--exclude', default='',
                    help='comma separated path prefixes that must never carry an ad, '
                         'e.g. app/ for the drill path')
    a = ap.parse_args()
    EXCLUDE[:] = [x.strip().rstrip('/') for x in a.exclude.split(',') if x.strip()]
    if a.action == 'apply':
        apply(a.root, a.key, a.insert_if_missing, a.width, a.height)
    elif a.action == 'revert':
        revert(a.root, a.key)
    else:
        sys.exit(check(a.root, a.key))
