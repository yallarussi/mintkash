#!/usr/bin/env node
/**
 * The payout arithmetic on mintkash.com is generated from the same function the app pays from.
 *
 * The site says "45 days of showing up, or 33 days with three game rounds" in fifteen places and
 * prints a day-by-day table that adds up to it. Those numbers used to be typed into the HTML, which
 * means the first time STREAK_LADDER or the game rules changed, the site would have carried two
 * numbers for the same fact and one of them would be wrong.
 *
 * This script derives them from `daysToFirstPayout()` in _worker.js and rewrites the site in place:
 *
 *   node scripts/site-numbers.mjs --write   rewrite site/ from the code
 *   node scripts/site-numbers.mjs --check   exit 1 if any number in site/ disagrees with the code
 *
 * `--check` runs inside the deploy's copy gate (scripts/site-check.mjs), so a deploy cannot ship a
 * site whose arithmetic no longer matches the app. The site tree is committed byte-identical to
 * what mintkash.com serves, which is why the numbers are written into it rather than rendered at
 * upload time: there is no upload-time transform in this project, and the parity check in
 * deploy.sh depends on that.
 */
import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { daysToFirstPayout, STREAK_LADDER, GAME_POINTS_PER_ROUND, GAME_ROUNDS_PER_DAY, streakReward, ptsToPiasters } from "../_worker.js";

const egp = (piasters) => (piasters / 100).toFixed(2);

/** The day-by-day table, computed row by row from the same ladder and game rules. */
export function tableRows(rows = 8) {
  const games = GAME_POINTS_PER_ROUND * GAME_ROUNDS_PER_DAY;
  let cumulative = 0;
  const out = [];
  for (let day = 1; day <= rows; day++) {
    const daily = streakReward(day - 1);
    const totalPts = daily + games;
    cumulative += totalPts;
    out.push(
      // the unit lives in the table's caption, not in every cell: five columns each repeating
      // "جنيه" pushed the table past a 320px screen
      `<tr><td>${day}</td><td>${egp(ptsToPiasters(games))}</td><td>${egp(ptsToPiasters(daily))}</td><td>${egp(ptsToPiasters(totalPts))}</td><td>${egp(ptsToPiasters(cumulative)).replace(/\.00$/, "")}</td></tr>`
    );
  }
  return out.join("");
}

/** Rewrite one page's numbers. Returns the new text; the caller decides whether to keep it. */
export function render(text) {
  const only = daysToFirstPayout();
  const withGames = daysToFirstPayout({ games: true });
  let out = text;
  // "45 يوم بالحضور اليومي" / "45 يومًا بالحضور اليومي" — the number of days with nothing but showing up
  out = out.replace(/(\d+)( يوم(?:ًا)? بالحضور اليومي)/g, `${only.days}$2`);
  // "33 يوم مع 3 جولات" and "33 يوم شغل يومي"
  out = out.replace(/(\d+)( يوم(?:ًا)? (?:مع 3 جولات|شغل يومي))/g, `${withGames.days}$2`);
  // the arithmetic table
  out = out.replace(/(<tbody data-mk-table="day-by-day">)[\s\S]*?(<\/tbody>)/, `$1\n${tableRows()}\n    $2`);
  return out;
}

function pages(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) pages(full, acc);
    else if (name.endsWith(".html")) acc.push(full);
  }
  return acc;
}

/** Verify every page against the code. Returns true when the site and the app agree. */
export function checkNumbers(siteDir = "site", { quiet = false } = {}) {
  const only = daysToFirstPayout();
  const withGames = daysToFirstPayout({ games: true });
  const drift = [];
  for (const file of pages(siteDir)) {
    const text = readFileSync(file, "utf8");
    const rendered = render(text);
    if (rendered === text) continue;
    // say exactly which number is wrong, not that "the file differs"
    const lines = text.split("\n");
    const fixed = rendered.split("\n");
    lines.forEach((line, i) => {
      if (line !== fixed[i]) drift.push({ file: relative(siteDir, file), line: i + 1, now: line.trim().slice(0, 120), should: fixed[i].trim().slice(0, 120) });
    });
  }
  if (!drift.length) {
    if (!quiet) console.log(`ok: payout arithmetic matches the app (${only.days} days showing up, ${withGames.days} with games)`);
    return true;
  }
  for (const d of drift) {
    console.log(`FAIL ${d.file}:${d.line}`);
    console.log(`  site says: ${d.now}`);
    console.log(`  code says: ${d.should}`);
  }
  console.log(`\n${drift.length} line(s) disagree with daysToFirstPayout(). Run: node scripts/site-numbers.mjs --write`);
  return false;
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  const siteDir = process.argv.find((a) => a.startsWith("--site="))?.slice(7) || "site";
  if (process.argv.includes("--write")) {
    let changed = 0;
    for (const file of pages(siteDir)) {
      const text = readFileSync(file, "utf8");
      const rendered = render(text);
      if (rendered !== text) { writeFileSync(file, rendered); changed++; }
    }
    console.log(`wrote ${changed} file(s) from daysToFirstPayout()`);
  }
  const ok = checkNumbers(siteDir);
  process.exit(ok ? 0 : 1);
}
