#!/usr/bin/env python3
# MintKash guides build. Every figure lives in NUMBERS; every page is a template in pages/.
# Change a number here and re-run: the prose in all pages follows.
import json, os, re, shutil, sys, pathlib

NUMBERS = {}

# ---- the only inputs. Everything user-facing is derived from these three plus the ladder.
LADDER = [10, 12, 15, 20, 25, 30, 40]   # STREAK_LADDER in _worker.js; credited as POINTS (x3 piasters)
PPP = 3                                  # PIASTERS_PER_POINT
GAME_PTS_ROUND, GAME_ROUNDS_DAY = 5, 3   # GAME_POINTS_PER_ROUND, GAME_ROUNDS_PER_DAY
FIRST_EGP_PIASTERS, NEXT_EGP_PIASTERS = 5000, 10000
CAP_PIASTERS = 400000

GAME_PTS_DAY = GAME_PTS_ROUND * GAME_ROUNDS_DAY
GAME_P_DAY = GAME_PTS_DAY * PPP
_days, _cum = [], 0
for i, v in enumerate(LADDER):
    _bonus = v * PPP
    _cum += GAME_P_DAY + _bonus
    _days.append({"day": i + 1, "game": GAME_P_DAY, "bonus": _bonus, "total": GAME_P_DAY + _bonus, "cum": _cum})
FLAT_P_DAY = GAME_P_DAY + LADDER[-1] * PPP
DAYS_TO_FIRST = len(LADDER)
_c = _cum
while _c < FIRST_EGP_PIASTERS:
    _c += FLAT_P_DAY
    DAYS_TO_FIRST += 1

egp = lambda p: "%.2f" % (p / 100)
NUMBERS.update({
    "UPDATED": "20 ديسمبر 2026",
    "PTS": "1,000", "EGP_PER_PTS": "30.00", "PIASTERS": str(PPP),
    "FIRST_EGP": egp(FIRST_EGP_PIASTERS), "FIRST_PTS": "{:,}".format(round(FIRST_EGP_PIASTERS / PPP)),
    "NEXT_EGP": egp(NEXT_EGP_PIASTERS), "NEXT_PTS": "{:,}".format(round(NEXT_EGP_PIASTERS / PPP)),
    "PER_DAY": "1", "CAP_EGP": egp(CAP_PIASTERS), "CAP_PTS": "{:,}".format(round(CAP_PIASTERS / PPP)), "FEE": "0.00",
    "GAME_PTS": str(GAME_PTS_ROUND), "GAME_ROUNDS": str(GAME_ROUNDS_DAY),
    "GAME_PTS_DAY": str(GAME_PTS_DAY), "GAME_EGP_DAY": egp(GAME_P_DAY), "GAME_EGP_ROUND": egp(GAME_PTS_ROUND * PPP),
    "STREAK_LOW": egp(LADDER[0] * PPP), "STREAK_HIGH": egp(LADDER[-1] * PPP),
    "DAY_LOW": egp(GAME_P_DAY + LADDER[0] * PPP), "DAY_HIGH": egp(FLAT_P_DAY),
    "SUM7": egp(_cum), "DAYS_FIRST": str(DAYS_TO_FIRST),
    "PLATFORM_GAME_PTS": "500", "PLATFORM_GAME_EGP": egp(500 * PPP),
    "REF_PTS": "250", "REF_EGP": egp(250 * PPP), "REF_CAP": "20",
    "CONV_ROWS": [
        ("100", "3.00"), ("250", "7.50"), ("500", "15.00"), ("1,000", "30.00"),
        ("1,667", "50.01"), ("3,334", "100.02"), ("5,000", "150.00"), ("133,334", "4,000.02"),
    ],
})

HERE = pathlib.Path(__file__).resolve().parent
PAGES = HERE / "pages"
# Output defaults to ./out next to this file, so a clean clone can run it with no setup.
# Pass --out DIR to write somewhere else (e.g. a copy of the live site).
OUT = HERE / "out"

# The version of each stylesheet is whatever the site actually pins. Holding a second copy here is how
# these guides ended up pointing at site.css?v=eff80d0a while the site served 2798251e: every guide
# page asked for a file that no longer existed in the cache. Read it from the site, and fail loudly
# rather than guess if the site stops pinning one.
SITE_DIR = HERE.parent.parent / "site"

def asset_version(asset):
    home = SITE_DIR / "index.html"
    try:
        html = home.read_text(encoding="utf-8")
    except OSError as e:
        sys.exit("FAILED: cannot read %s (%s). The guides take their stylesheet versions from it."
                 % (home, e.strerror or e))
    m = re.search(r"/assets/%s\?v=([0-9a-f]+)" % re.escape(asset), html)
    if not m:
        sys.exit("FAILED: %s does not pin /assets/%s?v=<version>. The guides would point at a "
                 "stylesheet version nothing serves." % (home, asset))
    return m.group(1)

CSS_V, TOKENS_V = asset_version("site.css"), asset_version("tokens.css")
FONT400_V, FONT700_V = asset_version("fonts/plex-arabic-400.woff2"), asset_version("fonts/plex-arabic-700.woff2")

# The favicon is not under /assets/, so it has its own line to read. Same rule: the guides take the
# version from the site instead of pinning a literal that can drift.
def favicon_version():
    home = SITE_DIR / "index.html"
    try:
        html = home.read_text(encoding="utf-8")
    except OSError as e:
        sys.exit("FAILED: cannot read %s (%s)." % (home, e.strerror or e))
    m = re.search(r"/favicon\.svg\?v=([0-9a-f]+)", html)
    if not m:
        sys.exit("FAILED: %s does not pin /favicon.svg?v=<version>." % home)
    return m.group(1)
FAVICON_V = favicon_version()
if "--out" in sys.argv:
    OUT = pathlib.Path(sys.argv[sys.argv.index("--out") + 1]).resolve()

HEAD = """<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{title}</title>
<meta name="description" content="{desc}">
<link rel="canonical" href="{url}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="MintKash">
<meta property="og:title" content="{title}">
<meta property="og:description" content="{desc}">
<meta property="og:url" content="{url}">
<meta property="og:locale" content="ar_EG">
<meta name="theme-color" content="#FAF7F1">
<link rel="icon" href="/favicon.svg?v={favicon_ver}" type="image/svg+xml">
<link rel="preload" href="/assets/fonts/plex-arabic-700.woff2?v={font700_ver}" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/assets/fonts/plex-arabic-400.woff2?v={font400_ver}" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/assets/tokens.css?v={tokens_ver}">
<link rel="stylesheet" href="/assets/site.css?v={css_ver}">
<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{{"token": "cc17feb7e5a2454683400b998316a971"}}'></script>
<script type="application/ld+json">{{"@context":"https://schema.org","@type":"Article","headline":"{h1}","inLanguage":"ar","datePublished":"2026-12-20","dateModified":"2026-12-20","author":{{"@type":"Organization","name":"MintKash"}},"publisher":{{"@type":"Organization","name":"MintKash"}},"mainEntityOfPage":"{url}"}}</script>
</head>
<body>
<a class="skip" href="#main">تخطَّ إلى المحتوى</a>
<header class="site-head" id="siteHead">
  <div class="shell head-in">
    <a class="brand" href="/" aria-label="MintKash"><svg class="brand-mark" viewBox="0 0 32 32" width="28" height="28" aria-hidden="true" focusable="false">
        <rect width="32" height="32" rx="9" fill="var(--ink-900)"/>
        <path d="M9.5 22.5V11l6.5 5.9 6.5-5.9v11.5" fill="none" stroke="var(--accent)" stroke-width="2.6"
              stroke-linecap="round" stroke-linejoin="round"/>
      </svg><span>MintKash</span></a>
    <nav class="head-nav" aria-label="التنقل"><a href="/app/">التطبيق</a><a href="/guides/" aria-current="page">الأدلة</a><a href="/faq/">الأسئلة</a><a class="lang" href="/en/" hreflang="en" lang="en">EN</a></nav>
  </div>
</header>
<main id="main">
<div class="shell doc">
"""

# The banner unit belongs in the generated page, not in a step someone remembers after the build: a
# rebuild that drops it costs revenue silently. Basel's decision on 2026-12-21 is ads back on, with
# gambling and fake-notification creatives excluded - that exclusion is a network-side setting, not
# something this template can express. deploy.sh signs for the unit before upload (AD_EXPECT=some).
AD_KEY = "00b0e1202d45dc9b8a2254b54bf39123"
AD_SLOT = ('<div class="ad-slot"><div class="ad-inner"><script>\n'
           "  atOptions = { 'key' : '%s', 'format' : 'iframe', 'height' : 50, 'width' : 320, "
           "'params' : {} };\n"
           '</script>\n'
           '<script data-cfasync="false" src="https://bauval.org/22/%s"></script></div></div>' % (AD_KEY, AD_KEY))

FOOT = """</div>
""" + AD_SLOT + """
</main>
<footer class="site-foot">
  <div class="shell">
    <div class="foot-in">
      <a class="foot-brand" href="/"><svg class="brand-mark" viewBox="0 0 32 32" width="28" height="28" aria-hidden="true" focusable="false">
        <rect width="32" height="32" rx="9" fill="var(--ink-900)"/>
        <path d="M9.5 22.5V11l6.5 5.9 6.5-5.9v11.5" fill="none" stroke="var(--accent)" stroke-width="2.6"
              stroke-linecap="round" stroke-linejoin="round"/>
      </svg><span>MintKash · mintkash.com</span></a>
      <nav class="foot-links" aria-label="روابط"><a href="/guides/">الأدلة</a><a href="/terms/">الشروط</a><a href="/privacy/">الخصوصية</a><a href="/faq/">أسئلة شائعة</a><a href="/contact/">تواصل</a><a href="/app/">التطبيق</a></nav>
    </div>
    <p class="small" style="margin-block-start:var(--sp-4)">MintKash · التسجيل مجاني، من غير بطاقة · السحب من 50 جنيه، من غير عمولة · بنراجع الطلب وبنحوّل · الشروط منشورة</p>
  </div>
</footer>
<script data-cfasync="false" src="/cdn-cgi/scripts/5c5dd728/cloudflare-static/email-decode.min.js"></script>
</body>
</html>
"""


def render(tpl, slug, title, desc, h1):
    body = tpl
    for k, v in NUMBERS.items():
        if isinstance(v, str):
            body = body.replace("{{%s}}" % k, v)
    # conversion table rows
    rows = "".join(
        '<tr><td class="num">%s</td><td class="num">%s جنيه</td></tr>' % (p, e) for p, e in NUMBERS["CONV_ROWS"]
    )
    body = body.replace("{{CONV_TABLE}}", rows)
    day_rows = "".join(
        "<tr><td>%d</td><td>%s جنيه</td><td>%s جنيه</td><td>%s جنيه</td><td>%s</td></tr>"
        % (d["day"], egp(d["game"]), egp(d["bonus"]), egp(d["total"]), egp(d["cum"]).rstrip("0").rstrip(".") if False else egp(d["cum"]))
        for d in _days
    )
    day_rows += ('<tr><td>8 وأي يوم بعده</td><td>%s</td><td>%s</td><td>%s</td><td>+%s كل يوم</td></tr>'
                 % (egp(GAME_P_DAY), egp(LADDER[-1] * PPP), egp(FLAT_P_DAY), egp(FLAT_P_DAY)))
    body = body.replace("{{DAY_TABLE}}", day_rows)
    url = "https://mintkash.com/guides/" + ((slug + "/") if slug else "")
    head = HEAD.format(title=title, desc=desc, slug=slug, h1=h1, url=url, css_ver=CSS_V, tokens_ver=TOKENS_V,
                        font400_ver=FONT400_V, font700_ver=FONT700_V, favicon_ver=FAVICON_V)
    return head + body + FOOT


def main():
    out = {}
    # Clear the tree we own before writing: a retired page must not survive a rebuild and keep
    # answering its old URL with an old number.
    try:
        if (OUT / "guides").exists():
            shutil.rmtree(OUT / "guides")
        (OUT / "guides").mkdir(parents=True, exist_ok=True)
    except OSError as e:
        sys.exit("FAILED: cannot write to %s (%s). Pass --out DIR with a directory you can write."
                 % (OUT, e.strerror or e))

    for f in sorted(PAGES.glob("*.html")):
        try:
            text = f.read_text(encoding="utf-8")
        except OSError as e:
            sys.exit("FAILED: cannot read %s (%s)." % (f, e.strerror or e))
        meta = {}
        for key in ("slug", "title", "desc", "h1"):
            m = re.search(r"^<!--%s:(.*?)-->\s*$" % key, text, re.M)
            if not m:
                sys.exit("FAILED: %s has no <!--%s:...--> header line." % (f.name, key))
            meta[key] = m.group(1).strip()
        body = re.sub(r"^<!--(slug|title|desc|h1):.*?-->\s*$", "", text, flags=re.M)
        for k in ("title", "desc", "h1"):
            for nk, nv in NUMBERS.items():
                if isinstance(nv, str):
                    meta[k] = meta[k].replace("{{%s}}" % nk, nv)
        html = render(body, meta["slug"], meta["title"], meta["desc"], meta["h1"])
        left = re.findall(r"\{\{[A-Z_]+\}\}", html)
        if left:
            sys.exit("FAILED: %s still has placeholders with no value: %s" % (f.name, ", ".join(sorted(set(left)))))
        d = OUT / "guides" / meta["slug"].strip("/")
        try:
            d.mkdir(parents=True, exist_ok=True)
            (d / "index.html").write_text(html, encoding="utf-8")
        except OSError as e:
            sys.exit("FAILED: cannot write %s (%s)." % (d / "index.html", e.strerror or e))
        out[meta["slug"].strip("/") or "hub"] = len(html.encode("utf-8"))

    # A build that writes nothing must not look like a build that worked.
    if not out:
        sys.exit("FAILED: no pages were written. Check that %s holds the page templates." % PAGES)
    for k, v in sorted(out.items()):
        path = OUT / "guides" / ("" if k == "hub" else k) / "index.html"
        print("wrote %s  %d bytes" % (path, v))


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit("stopped")
