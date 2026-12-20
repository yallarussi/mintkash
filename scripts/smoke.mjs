#!/usr/bin/env node
/**
 * Read-only smoke test: the public paths answer, the API is up, the database is reachable.
 * Safe to run against production at any time. Exits non-zero on failure.
 *
 *   node scripts/smoke.mjs [--base https://app.mintkash.com] [--site https://mintkash.com] [--commit <sha>]
 */
const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf("--" + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const SITE = (arg("site", "https://mintkash.com")).replace(/\/+$/, "");
const APP = (arg("base", "https://app.mintkash.com")).replace(/\/+$/, "");
const COMMIT = arg("commit", "");

let failures = 0;
function check(name, ok, detail = "") {
  if (ok) console.log(`PASS  ${name}`);
  else { failures += 1; console.log(`FAIL  ${name}${detail ? "  —  " + detail : ""}`); }
}

// Redirects are followed: /terms 308s to /terms/ and the app 303s / to /signup. What matters is
// where a visitor lands.
async function code(url, expect) {
  try {
    const res = await fetch(url, { redirect: "follow", headers: { "user-agent": "MintKashSmoke/1.0" } });
    const ok = expect.includes(res.status);
    check(`${url} -> ${res.status}${res.url !== url ? " (" + res.url + ")" : ""}`, ok, ok ? "" : `expected ${expect.join(" or ")}`);
    return res;
  } catch (err) {
    check(`${url} reachable`, false, String((err && err.message) || err));
    return null;
  }
}

const GAMES = ["reaction", "snareway", "shift-change", "motaharrak", "full-tray"];

const targets = [
  [SITE + "/", [200]],
  [SITE + "/terms", [200]],
  [SITE + "/privacy", [200]],
  [SITE + "/app/", [200]],
  [APP + "/signup", [200]],
  [APP + "/", [200]],
  // the games are static files; a deploy that drops them must fail here, not ship
  ...GAMES.map((g) => [APP + "/game/" + g + ".html", [200]]),
];
for (const [url, expect] of targets) await code(url, expect);

for (const g of GAMES) {
  const res = await fetch(APP + "/game/" + g + ".html", { headers: { "user-agent": "MintKashSmoke/1.0" } });
  const body = await res.text();
  check(`game ${g} serves a real page`, res.status === 200 && /<canvas|<script/i.test(body) && body.length > 800,
    `status ${res.status}, ${body.length} bytes`);
}

try {
  const res = await fetch(APP + "/api/health", { headers: { "user-agent": "MintKashSmoke/1.0" } });
  const j = await res.json().catch(() => null);
  check("health answers 200", res.status === 200, `status ${res.status}`);
  check("health ok", !!(j && j.ok), JSON.stringify(j).slice(0, 200));
  check("database reachable from the app", !!(j && j.db && j.db.ok), JSON.stringify(j && j.db));
  if (COMMIT) check("deployed commit is the one just deployed", j && j.commit === COMMIT, `${j && j.commit} != ${COMMIT}`);
  console.log(`\nhealth: ${JSON.stringify(j)}`);
} catch (err) {
  check("health reachable", false, String((err && err.message) || err));
}

console.log(failures ? `\nFAILED: ${failures} check(s)` : "\nOK");
process.exit(failures ? 1 : 0);
