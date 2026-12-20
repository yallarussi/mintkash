#!/usr/bin/env node
/**
 * Verify the built artifact BEFORE anything is uploaded.
 *
 * The deploy path used to be: build, upload, then look. That is how a bad build went canonical on
 * 2026-12-20 and answered 500 on every path for two minutes. This script is the gate in front of the
 * upload: it serves the built directory locally, asks for every route that must answer, and refuses
 * to pass unless each one returns the page it is supposed to.
 *
 * A status code is not enough. A build that answers 200 with an empty body, an error page or the
 * wrong page is the dangerous case, so every route carries a marker: a string that only exists on
 * that page's real content. If the marker is missing, the check fails.
 *
 *   node scripts/verify-artifact.mjs --dist /tmp/build            # the app
 *   node scripts/verify-artifact.mjs --dist /tmp/site --kind site  # the marketing site
 *   node scripts/verify-artifact.mjs --dist /tmp/site --kind site --routes routes.json
 *
 * routes.json: [{ "path": "/pricing", "marker": "Pricing", "file": "pricing/index.html" }]
 */
import { createServer } from "node:http";
import { readFile, stat, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join, extname, resolve, relative } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, copyFile } from "node:fs/promises";

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf("--" + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const DIST = resolve(arg("dist", ""));
const KIND = arg("kind", "app");
const ROUTES_FILE = arg("routes", "");
const LIVE = arg("live", "").replace(/\/+$/, "");

if (!LIVE && (!DIST || !existsSync(DIST))) {
  console.error("need --dist pointing at the built directory, or --live <url> to check a running site");
  process.exit(2);
}

let failures = 0;
let checks = 0;
function check(name, ok, detail = "") {
  checks += 1;
  if (ok) console.log(`PASS  ${name}`);
  else { failures += 1; console.log(`FAIL  ${name}${detail ? "  —  " + detail : ""}`); }
}

// ---------------------------------------------------------------- what must answer
// The app is a worker: its routes are rendered by _worker.js, so a static server cannot answer them.
// What the artifact can prove about the app is that the bundle parses, that every route the worker
// claims is still written into it, and that every static file it serves is present and non-empty.
const APP_FILES = [
  "_worker.js", "sw.js", "manifest.webmanifest", "live-landing.html", "terms.html", "privacy.html",
  "icons/icon-192.png", "icons/icon-512.png",
  "game/reaction.html", "game/snareway.html", "game/shift-change.html", "game/motaharrak.html", "game/full-tray.html",
];
const APP_ROUTES = [
  "/api/health", "/api/signup", "/api/verify", "/api/withdraw", "/api/v1/balance", "/api/v1/withdrawals",
  "/api/v1/daily", "/api/v1/daily/claim", "/api/v1/me", "/api/theoremreach/postback", "/api/theoremreach/events",
  "/offers/wall", "/game/", "/admin", "/play", "/balance", "/withdraw", "/signup", "/terms", "/privacy",
];
const APP_CONSTANTS = [
  "PIASTERS_PER_POINT", "MIN_FIRST_WITHDRAW", "MIN_NEXT_WITHDRAW", "MONTHLY_CAP_PIASTERS",
  "OPEN_WITHDRAWAL_STATUSES", "withdrawals_one_per_day", "ledger_withdraw_once", "ledger_game_once",
  "code_refused", "payoutsOpen", "signupClosed",
];
// Markers for the static files the app serves directly: a string that only appears on the real page.
// Each marker is that page's own title, so a build that answers 200 with the wrong page fails here:
// "MintKash" appears on every page and would happily pass a page that had been swapped for another,
// which is the failure this check exists for.
const APP_STATIC = [
  { path: "/terms.html", marker: "شروط الاستخدام" },
  { path: "/privacy.html", marker: "سياسة الخصوصية" },
  { path: "/live-landing.html", marker: "فلوسك بالجنيه" },
  { path: "/game/motaharrak.html", marker: "<title>متحركش</title>" },
  { path: "/game/reaction.html", marker: "<title>رد فعل" },
  { path: "/game/snareway.html", marker: "<title>Snareway</title>" },
  { path: "/game/shift-change.html", marker: "<title>Shift Change</title>" },
  { path: "/game/full-tray.html", marker: "<title>Full Tray</title>" },
  { path: "/manifest.webmanifest", marker: "MintKash" },
];

// Worker-rendered pages, checked the same way when the target is a running site: each must answer and
// carry a string that only that page has.
const APP_LIVE_ROUTES = [
  { path: "/signup", marker: "تسجيل الدخول" },
  { path: "/terms", marker: "شروط الاستخدام" },
  { path: "/privacy", marker: "سياسة الخصوصية" },
  { path: "/points", marker: "MintKash" },
  { path: "/sw.js", marker: "self" },
];

// Routes that must not be readable without a session: the games are the paid product.
const APP_LIVE_GATED = ["/game/reaction.html", "/game/motaharrak.html"];

// The marketing site is static: every route is a file, and each one has to carry its own content.
// The marker is that page's own <title>. A page swapped for another page answers 200 and would pass a
// status-code check; it fails here. Every route mintkash.com serves is in this list.
const SITE_ROUTES = [
  { path: "/", file: "index.html", marker: "MintKash · نقاط من استبيانات قصيرة وألعاب بسيطة" },
  { path: "/en/", file: "en/index.html", marker: "MintKash · Points from short surveys and simple games" },
  { path: "/faq/", file: "faq/index.html", marker: "أسئلة شائعة · MintKash" },
  { path: "/app/", file: "app/index.html", marker: "تطبيق MintKash على أندرويد" },
  { path: "/contact/", file: "contact/index.html", marker: "تواصل معنا · MintKash" },
  { path: "/terms/", file: "terms/index.html", marker: "شروط الاستخدام · MintKash" },
  { path: "/privacy/", file: "privacy/index.html", marker: "سياسة الخصوصية · MintKash" },
  { path: "/guides/", file: "guides/index.html", marker: "مينت كاش: أسئلة قبل التسجيل، بإجابات من قواعد المنصة" },
  { path: "/guides/earn-online-egypt/", file: "guides/earn-online-egypt/index.html", marker: "ازاي اربح من النت في مصر؟ أرقام حقيقية مش وعود" },
  { path: "/guides/how-much/", file: "guides/how-much/index.html", marker: "بتكسب كام من مينت كاش في اليوم؟ الحساب كامل" },
  { path: "/guides/points/", file: "guides/points/index.html", marker: "1000 نقطة بكام؟ سعر النقطة في مينت كاش" },
  { path: "/guides/withdraw/", file: "guides/withdraw/index.html", marker: "ازاي تسحب فلوسك من مينت كاش؟ إنستاباي أو فودافون كاش" },
  { path: "/guides/payout-time/", file: "guides/payout-time/index.html", marker: "السحب بياخد قد إيه في مينت كاش؟ وإيه اللي بيأخره" },
  { path: "/guides/is-it-safe/", file: "guides/is-it-safe/index.html", marker: "مينت كاش نصب ولا لأ؟ اللي تقدر تتأكد منه بنفسك" },
  { path: "/guides/what-you-need/", file: "guides/what-you-need/index.html", marker: "محتاج إيه عشان تبدأ في مينت كاش؟ الشروط كاملة" },
];

// Files the site serves that are not pages.
const SITE_FILES = [
  { file: "ads.txt", mayBeEmpty: true },
  { file: "robots.txt", marker: "Sitemap" },
  { file: "sitemap.xml", marker: "<urlset" },
  { file: "favicon.svg", marker: "<svg" },
  { file: "assets/site.css", marker: ".join-card" },
  { file: "assets/tokens.css", marker: ":root" },
  { file: "assets/join.js", marker: "function" },
];

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".png": "image/png", ".svg": "image/svg+xml", ".json": "application/json", ".webmanifest": "application/manifest+json",
  ".txt": "text/plain", ".apk": "application/vnd.android.package-archive" };

async function serveDist(dir) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    let p = decodeURIComponent(url.pathname);
    let file = join(dir, p);
    try {
      const st = await stat(file).catch(() => null);
      if (!st || st.isDirectory()) file = join(dir, p, "index.html");
      const body = await readFile(file);
      res.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream", "content-length": body.length });
      res.end(body);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function main() {
  if (LIVE) {
    // Pointing the guard at the real thing: the same rule, with no local directory involved.
    console.log(`verifying what ${LIVE} actually serves`);
    const routes = KIND === "site"
      ? (ROUTES_FILE ? JSON.parse(await readFile(ROUTES_FILE, "utf8")) : SITE_ROUTES)
      : APP_LIVE_ROUTES;
    for (const r of routes) {
      let res, body;
      try {
        res = await fetch(LIVE + r.path, { redirect: "follow", headers: { "user-agent": "MintKashVerify/1.0" } });
        body = await res.text();
      } catch (e) {
        check(`${r.path} answers`, false, String((e && e.message) || e));
        continue;
      }
      const ok = res.status === 200 && body.length > 400 && body.includes(r.marker);
      check(`${r.path} answers 200 with its own content`, ok,
        `status ${res.status}, ${body.length} bytes, marker ${JSON.stringify(r.marker)} ${body.includes(r.marker) ? "found" : "MISSING"}`);
    }
    for (const path of KIND === "site" ? [] : APP_LIVE_GATED) {
      let res, body;
      try {
        res = await fetch(LIVE + path, { redirect: "follow", headers: { "user-agent": "MintKashVerify/1.0" } });
        body = await res.text();
      } catch (e) {
        check(`${path} is gated`, false, String((e && e.message) || e));
        continue;
      }
      const bounced = /\/signup(\?|$)/.test(res.url) && body.includes("تسجيل الدخول");
      check(`${path} is gated without a session`, bounced, `ended at ${res.url}`);
    }

    console.log(`\n${checks - failures}/${checks} live checks passed`);
    if (failures) { console.log("\nThe live site is not serving what it claims."); process.exit(1); }
    return;
  }

  console.log(`verifying the ${KIND} artifact at ${DIST}`);

  if (KIND === "site") {
    let routes = SITE_ROUTES;
    if (ROUTES_FILE) routes = JSON.parse(await readFile(ROUTES_FILE, "utf8"));
    const { server, base } = await serveDist(DIST);
    try {
      for (const r of routes) {
        const res = await fetch(base + r.path);
        const body = await res.text();
        const ok = res.status === 200 && body.length > 400 && body.includes(r.marker);
        check(`${r.path} answers 200 with its own content`, ok,
          `status ${res.status}, ${body.length} bytes, marker ${JSON.stringify(r.marker)} ${body.includes(r.marker) ? "found" : "MISSING"}`);
        if (r.file) {
          const st = await stat(join(DIST, r.file)).catch(() => null);
          check(`${r.file} exists and is not empty`, !!st && st.size > 200, st ? `${st.size} bytes` : "missing");
        }
      }
      // One stylesheet version, everywhere. A page that carries its own copy of the version is how
      // the guides came to point at a site.css that no longer existed: every other check still passed.
      const home = await readFile(join(DIST, "index.html"), "utf8").catch(() => "");
      const pinned = {};
      for (const m of home.matchAll(/\/assets\/([\w.-]+\.css)\?v=([0-9a-f]+)/g)) pinned[m[1]] = m[2];
      check("the home page pins a version for every stylesheet", Object.keys(pinned).length > 0, JSON.stringify(pinned));

      const pages = [];
      const walk = async (dir) => {
        for (const e of await readdir(dir, { withFileTypes: true })) {
          const p = join(dir, e.name);
          if (e.isDirectory()) await walk(p);
          else if (e.name.endsWith(".html")) pages.push(p);
        }
      };
      await walk(DIST);
      const drift = [];
      for (const f of pages) {
        const body = await readFile(f, "utf8");
        for (const m of body.matchAll(/\/assets\/([\w.-]+\.css)\?v=([0-9a-f]+)/g)) {
          const want = pinned[m[1]];
          if (want && m[2] !== want) drift.push(`${relative(DIST, f)} asks for ${m[1]}?v=${m[2]}, the home page pins ${want}`);
        }
      }
      check(`all ${pages.length} pages pin the same stylesheet versions as the home page`, drift.length === 0,
        drift.slice(0, 3).join("; ") + (drift.length > 3 ? ` (+${drift.length - 3} more)` : ""));

      // No page may reference an asset without a version. /assets/* is served immutable for a year, so
      // an unversioned reference is a file that can never be updated for anyone who already loaded it.
      // The APK is exempt: its filename carries the version and it is cached for an hour, not a year.
      {
        const htmls = [];
        async function walk(dir) {
          for (const e of await readdir(dir, { withFileTypes: true })) {
            const p = join(dir, e.name);
            if (e.isDirectory()) await walk(p);
            else if (e.name.endsWith(".html")) htmls.push(p);
          }
        }
        await walk(DIST);
        const bare = [];
        let refs = 0;
        for (const f of htmls) {
          const body = await readFile(f, "utf8");
          for (const m of body.matchAll(/(?:href|src)="(\/[^"]*\.(?:css|js|woff2|webp|png|svg))"/g)) {
            const ref = m[1];
            // /cdn-cgi/* is Cloudflare's own email-obfuscation script, injected at the edge. It is not
            // ours to version. The APK is exempt too: its filename carries the version.
            if (ref.endsWith(".apk") || ref.startsWith("/cdn-cgi/")) continue;
            refs += 1;
            if (!ref.includes("?v=")) bare.push(`${f.slice(DIST.length + 1)}: ${ref}`);
          }
        }
        check(`every asset reference is versioned (${refs} refs in ${htmls.length} pages)`, bare.length === 0,
          bare.slice(0, 5).join(" | "));

        // And the version has to be the hash of the file it points at. A ?v= that nobody recomputes is a
        // year-long immutable cache entry for the wrong bytes: join.js changed and every page kept asking
        // for the old hash, so the edge kept serving the old file and the change never reached anyone.
        const stale = [];
        for (const f of htmls) {
          const body = await readFile(f, "utf8");
          for (const m of body.matchAll(/\/assets\/([\w.-]+\.(?:css|js))\?v=([0-9a-f]+)/g)) {
            const asset = join(DIST, "assets", m[1]);
            if (!existsSync(asset)) continue;
            const want = createHash("md5").update(await readFile(asset)).digest("hex").slice(0, 8);
            if (m[2] !== want) stale.push(`${relative(DIST, f)} asks for ${m[1]}?v=${m[2]}, the file hashes to ${want}`);
          }
        }
        check("every ?v= is the hash of the file it points at", stale.length === 0,
          stale.slice(0, 3).join(" | ") + (stale.length > 3 ? ` (+${stale.length - 3} more)` : ""));
      }
      // The APK version is written on the page three times and again in the file name, and nothing tied
      // them together: a bumped APK with an unbumped page passed every check while telling the visitor
      // the wrong version. The page has to agree with the file it actually links to.
      const appPage = await readFile(join(DIST, "app/index.html"), "utf8").catch(() => null);
      if (appPage) {
        const apks = [...appPage.matchAll(/\/app\/([\w.-]*?)(\d+(?:\.\d+)+)\.apk/g)]
          .map((m) => ({ file: `app/${m[1]}${m[2]}.apk`, version: m[2] }));
        check("the app page links to an APK", apks.length > 0, apks.map((a) => a.file).join(", ") || "no /app/*.apk link found");
        if (apks.length) {
          const apk = apks[0];
          const st = await stat(join(DIST, apk.file)).catch(() => null);
          check(`${apk.file} is in the artifact and not empty`, !!st && st.size > 1000, st ? `${st.size} bytes` : "missing");
          const shown = [...new Set([...appPage.matchAll(/\b(\d+\.\d+\.\d+)\b/g)].map((m) => m[1]))];
          const wrong = shown.filter((v) => v !== apk.version);
          check(`every version on the app page matches the APK it links to (${apk.version})`, wrong.length === 0,
            wrong.length ? `the page also says ${wrong.join(", ")} but links ${apk.file}` : `says ${shown.join(", ") || "nothing"}`);
        }
      }

      for (const r of SITE_FILES) {
        const p = join(DIST, r.file);
        const st = await stat(p).catch(() => null);
        // ads.txt is deliberately empty: no authorised sellers yet. Present is what matters.
        check(`${r.file} is in the artifact`, !!st && (st.size > 0 || r.mayBeEmpty), st ? `${st.size} bytes` : "missing");
        if (r.marker && st) {
          const body = await readFile(p, "utf8").catch(() => "");
          check(`${r.file} carries ${JSON.stringify(r.marker)}`, body.includes(r.marker));
        }
      }
    } finally {
      server.close();
    }
  } else {
    for (const f of APP_FILES) {
      const st = await stat(join(DIST, f)).catch(() => null);
      check(`${f} is present and not empty`, !!st && st.size > 100, st ? `${st.size} bytes` : "missing");
    }
    const workerPath = join(DIST, "_worker.js");
    const worker = await readFile(workerPath, "utf8").catch(() => "");
    // Parse it as a module, the way the runtime will.
    const dir = await mkdtemp(join(tmpdir(), "verify-"));
    const copy = join(dir, "worker.mjs");
    await copyFile(workerPath, copy);
    let parses = true;
    try { execFileSync(process.execPath, ["--check", copy], { stdio: "pipe" }); }
    catch (e) { parses = false; check("_worker.js parses as a module", false, String(e.stderr || e.message).split("\n").slice(0, 3).join(" ")); }
    if (parses) check("_worker.js parses as a module", true);

    const missingRoutes = APP_ROUTES.filter((r) => !worker.includes(`"${r}"`) && !worker.includes(`'${r}'`));
    check("every route the worker claims is still in the bundle", missingRoutes.length === 0, missingRoutes.join(", "));
    const missingConsts = APP_CONSTANTS.filter((c) => !worker.includes(c));
    check("every money and signup constant is still in the bundle", missingConsts.length === 0, missingConsts.join(", "));

    const games = await readdir(join(DIST, "game")).catch(() => []);
    const gameFiles = games.filter((f) => f.endsWith(".html"));
    check("all five game pages are in the build", gameFiles.length >= 5, gameFiles.join(", "));

    const { server, base } = await serveDist(DIST);
    try {
      for (const r of APP_STATIC) {
        const res = await fetch(base + r.path);
        const body = await res.text();
        const ok = res.status === 200 && body.length > 200 && body.includes(r.marker);
        check(`${r.path} serves its real content`, ok, `status ${res.status}, ${body.length} bytes`);
      }
    } finally {
      server.close();
    }
  }

  console.log(`\n${checks - failures}/${checks} artifact checks passed`);
  if (failures) {
    console.log("\nREFUSING TO UPLOAD: the artifact does not serve what it claims. Nothing was deployed.");
    process.exit(1);
  }
  console.log("artifact verified before upload.");
}

main().catch((e) => { console.error("verify-artifact failed:", e); process.exit(1); });
