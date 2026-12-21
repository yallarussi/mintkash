#!/usr/bin/env python3
"""Set each <lastmod> in site/sitemap.xml from the last commit that touched the page.

    python3 scripts/sitemap-lastmod.py           # rewrite in place
    python3 scripts/sitemap-lastmod.py --check   # exit 1 if any date is stale

A hand-written date is either wrong or becomes wrong the moment someone edits a
page, and a sitemap whose lastmod never moves tells a crawler there is nothing
new. The date comes from git, never from today: a deploy is not an edit.
"""
import argparse
import datetime
import re
import subprocess
import sys

SITEMAP = "site/sitemap.xml"
BASE = "https://mintkash.com"


def page_path(loc):
    path = loc[len(BASE):] if loc.startswith(BASE) else loc
    path = path.split("#")[0].split("?")[0]
    if not path.endswith("/"):
        path += "/" if "." not in path.rsplit("/", 1)[-1] else ""
    rel = path.strip("/")
    return f"site/{rel}/index.html" if rel else "site/index.html"


def stamp_only(sha, path):
    """True when this commit changed nothing on the page but ?v= stamp values."""
    out = subprocess.run(["git", "show", "--unified=0", "--format=", sha, "--", path],
                         capture_output=True, text=True).stdout
    changed = [l for l in out.splitlines() if l[:1] in "+-" and l[:3] not in ("+++", "---")]
    if not changed:
        return False
    return all("?v=" in l for l in changed)


def last_commit(path):
    """Date of the last commit that really edited the page.

    A bulk re-stamp touches every page and would otherwise date the whole site
    today, which is exactly the signal that makes a crawler ignore lastmod.
    """
    shas = subprocess.run(["git", "log", "--format=%H %cs", "--", path],
                          capture_output=True, text=True).stdout.strip().splitlines()
    for line in shas:
        sha, date = line.split()
        if not stamp_only(sha, path):
            return date
    return shas[-1].split()[1] if shas else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    a = ap.parse_args()
    xml = open(SITEMAP, encoding="utf-8").read()
    stale, missing, total = [], [], 0

    def fix(m):
        nonlocal total
        block = m.group(0)
        loc = re.search(r"<loc>([^<]+)</loc>", block).group(1)
        total += 1
        date = last_commit(page_path(loc))
        if not date:
            missing.append(loc)
            return block
        cur = re.search(r"<lastmod>([^<]*)</lastmod>", block)
        if cur and cur.group(1) == date:
            return block
        stale.append((loc, cur.group(1) if cur else None, date))
        if cur:
            return block.replace(f"<lastmod>{cur.group(1)}</lastmod>", f"<lastmod>{date}</lastmod>")
        return block.replace("</loc>", f"</loc>\n    <lastmod>{date}</lastmod>", 1)

    new = re.sub(r"<url>.*?</url>", fix, xml, flags=re.S)
    print(f"urls {total}  updated {len(stale)}  no git history {len(missing)}")
    for loc, old, date in stale[:10]:
        print(f"  {loc}: {old} -> {date}")
    if a.check:
        return 1 if stale else 0
    if new != xml:
        open(SITEMAP, "w", encoding="utf-8").write(new)
    return 0


if __name__ == "__main__":
    sys.exit(main())
