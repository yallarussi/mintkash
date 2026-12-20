#!/usr/bin/env python3
# MintKash guides build. Every figure lives in NUMBERS; every page is a template in pages/.
# Change a number here and re-run: the prose in all pages follows.
import json, os, re, sys, pathlib

NUMBERS = {
    "UPDATED": "20 ديسمبر 2026",
    # the rate, one place
    "PTS": "1,000", "EGP_PER_PTS": "30.00", "PIASTERS": "3",
    # payout rules
    "FIRST_EGP": "50.00", "FIRST_PTS": "1,667",
    "NEXT_EGP": "100.00", "NEXT_PTS": "3,334",
    "PER_DAY": "1", "CAP_EGP": "4,000", "CAP_PTS": "133,334", "FEE": "0.00",
    # what you can earn today
    "GAME_PTS": "5", "GAME_EGP_ROUND": "0.15", "GAME_ROUNDS": "3", "GAME_PTS_DAY": "15", "GAME_EGP_DAY": "0.45",
    "STREAK_LOW": "0.10", "STREAK_HIGH": "0.40",
    "DAY_LOW": "0.55", "DAY_HIGH": "0.85",
    "DAYS_FIRST": "61", "WEEKS_FIRST": "حوالي شهرين",
    "PLATFORM_GAME_PTS": "500", "PLATFORM_GAME_EGP": "15.00",
    "REF_PTS": "250", "REF_EGP": "7.50", "REF_CAP": "20",
    # table rows for the conversion page (points -> EGP)
    "CONV_ROWS": [
        ("100", "3.00"), ("250", "7.50"), ("500", "15.00"), ("1,000", "30.00"),
        ("1,667", "50.01"), ("3,334", "100.02"), ("5,000", "150.00"), ("133,334", "4,000.02"),
    ],
}

ROOT = "/tmp/site"
PAGES = pathlib.Path("/tmp/gen/pages")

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
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="preload" href="/assets/fonts/plex-arabic-700.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/assets/fonts/plex-arabic-400.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/assets/tokens.css?v=7e610b71">
<link rel="stylesheet" href="/assets/site.css?v=eff80d0a">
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

FOOT = """</div>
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
    <p class="small" style="margin-block-start:var(--sp-4)">MintKash · التسجيل مفتوح · السحب مفتوح من 50 جنيه · الشروط منشورة</p>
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
    url = "https://mintkash.com/guides/" + ((slug + "/") if slug else "")
    head = HEAD.format(title=title, desc=desc, slug=slug, h1=h1, url=url)
    return head + body + FOOT


def main():
    out = {}
    for f in sorted(PAGES.glob("*.html")):
        text = f.read_text(encoding="utf-8")
        meta = {}
        for key in ("slug", "title", "desc", "h1"):
            m = re.search(r"^<!--%s:(.*?)-->\s*$" % key, text, re.M)
            if not m:
                sys.exit("missing %s in %s" % (key, f))
            meta[key] = m.group(1).strip()
        body = re.sub(r"^<!--(slug|title|desc|h1):.*?-->\s*$", "", text, flags=re.M)
        html = render(body, meta["slug"], meta["title"], meta["desc"], meta["h1"])
        d = os.path.join(ROOT, "guides", meta["slug"].strip("/"))
        os.makedirs(d, exist_ok=True)
        open(os.path.join(d, "index.html"), "w", encoding="utf-8").write(html)
        out[meta["slug"].strip("/") or "hub"] = len(html)
        left = re.findall(r"\{\{[A-Z_]+\}\}", html)
        if left:
            sys.exit("unreplaced placeholders in %s: %s" % (f.name, set(left)))
    for k, v in out.items():
        print("wrote /guides/%s/  %d bytes" % (k, v))


if __name__ == "__main__":
    main()
