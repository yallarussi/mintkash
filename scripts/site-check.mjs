#!/usr/bin/env node
/**
 * mintkash.com copy gate.
 *
 * The site promises money, so a sentence that states a condition is a sentence that turns into a
 * lie the first time a door closes. "التسجيل مفتوح" was true until the origin started answering
 * 404, and then it was false on every page for hours.
 *
 * The rule is a CATEGORY, not a word list: a present-tense verb that asserts the system is up
 * ("open", "available", "working", "live", "مفتوح", "شغال", "متاح") is a state claim. A sentence
 * that describes a property ("free", "no card", "from 50 EGP", "مجاني", "من غير بطاقة") is true
 * every second, including the seconds the site is down.
 *
 * Negated and conditional uses are fine: "not live", "when registration opens", "لسه مش شغال".
 * Statements that the thing is NOT up yet are printed as WARN (they fail safe, but they go stale
 * the day it opens, so they should be revisited).
 *
 * Run before any deploy of site/:
 *   node scripts/site-check.mjs [site]
 * Exit 0 = clean, 1 = a page claims a state.
 */
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative } from "node:path";

const SITE = process.argv[2] || "site";
const AR = "\\u0621-\\u064A";

// DEPLOY_APP_ONLY=1 ships the app project alone: the marketing tree is not in that deploy, so this
// gate has nothing to judge and must not block it. Only the marketing trees below are skipped — an
// explicit path to anything else is still checked, and no app check lives in this file.
const APP_ONLY = process.env.DEPLOY_APP_ONLY === "1";
const MARKETING_TREES = new Set(["site"]);
if (APP_ONLY && MARKETING_TREES.has(SITE)) {
  console.log(
    `DEPLOY_APP_ONLY=1 — ${SITE}/ is not part of this deploy, so the site copy gate is skipped. ` +
      "This script checks marketing copy only; the app gates (verify-artifact, smoke) still run in deploy.sh."
  );
  process.exit(0);
}

// Assertions that the system is up right now. [regex, what to write instead]
const STATE_CLAIMS = [
  [new RegExp(`(?<![${AR}])(مفتوح|مفتوحة|مفتوحين)(?![${AR}])`), "قول إن التسجيل مجاني، مش إنه مفتوح"],
  [new RegExp(`(?<![${AR}])(شغال|شغالة|شغالين)(?![${AR}])`), "قول إيه اللي بيعمله، مش إنه شغال"],
  [new RegExp(`(?<![${AR}])(متاح|متاحة|متاحين)(?![${AR}])`), "قول إيه المتاح، مش إنه متاح دلوقتي"],
  [/\b(open|opens|available|working|live|running)\b/i, "say what the thing is (free, from EGP 50), not that it is up"],
];

// Negation or deferral within the same clause: "not live", "when registration opens", "لسه مش شغال".
const SAFE_BEFORE = [
  new RegExp(`(مش|مفيش|غير|لسه مش|ولا)[^،.]{0,12}$`),
  /\b(not|no|never|isn'?t|aren'?t|non-|when|once|if|until|before|after|whether)\b[^.;]{0,24}$/i,
];

// Defined terms and ordinary phrases that use a state word without claiming the system is up.
// These are terms of art, not claims: "الرصيد المتاح" is a balance, "طلب مفتوح" is a request.
const ALLOWED = [
  /الرصيد المتاح|رصيدك المتاح|طلب مفتوح|طلبات مفتوحة|حساب مفتوح/,
  /\bworking on\b/i,
  /\bopen request\b|\bavailable balance\b/i,
];

// Promising to publish a real user's name. The proofs page is public, so a name is opt-in and
// anonymous by default; copy that promises a name is a privacy commitment nobody agreed to.
const NAME_PROMISE = [
  [new RegExp(`(بالاسم الأول|باسمه الأول|اسمه الأول|الاسم الأول والمبلغ)`), "السحب بيظهر من غير اسم؛ الاسم بس بموافقة صاحبه"],
  [/\b(with a first name|by first name|their first name|first name and the amount)\b/i, "payouts show no name; a name only with that person's consent"],
];

// The other direction: true today, stale the day it opens. Not fatal, but worth revisiting.
const UNAVAILABILITY = [
  [new RegExp(`(?<![${AR}])(بيتجهز|بيتبني|لسه مقفول|مقفول|مقفولة|قيد التنفيذ|مش جاهز)(?![${AR}])`), "لسه مش جاهز"],
  [/\b(in progress|being built|not live|not yet open)\b/i, "still not ready"],
];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (name.endsWith(".html")) out.push(p);
  }
  return out;
}

// One sentence is one claim. Questions are not claims.
function sentences(line) {
  return line.split(/(?<=[.!?؟])\s+/).map((s) => s.trim()).filter(Boolean);
}

let failures = 0;
let warnings = 0;
let checked = 0;

const files = walk(SITE);
// The app's pages are strings inside the worker, so its copy is checked in the same pass.
if (existsSync("_worker.js")) files.push("_worker.js");

for (const file of files) {
  checked++;
  // The worker is code, not copy: "open" there is a keyword, a key or a variable. Only the
  // name-promise rule applies to it, because that is a promise the app makes in its own strings.
  const isWorker = file === "_worker.js";
  const lines = readFileSync(file, "utf8").split("\n");
  const rel = relative(process.cwd(), file);

  lines.forEach((line, i) => {
    // Check what a person reads: tag-stripped text, plus the attribute strings that render
    // (meta description, alt, aria-label). Class names such as class="live" are not copy.
    const attrs = [...line.matchAll(/\b(?:content|alt|aria-label)="([^"]*)"/g)].map((m) => m[1]);
    // JSON-LD puts a question mark inside a quoted string, so "…؟" never ended a sentence and a
    // question read as a claim. Close the quote into a boundary before splitting.
    const text = (line.replace(/<[^>]*>/g, " ") + " " + attrs.join(" ")).replace(/([؟?])"/g, "$1 ");
    for (const s of sentences(text)) {
      const isQuestion = /[?؟]\s*(<\/[^>]+>\s*)*$/.test(s);

      for (const [re, advice] of isWorker ? [] : STATE_CLAIMS) {
        const m = re.exec(s);
        if (!m || isQuestion) continue;
        const before = s.slice(0, m.index);
        if (SAFE_BEFORE.some((r) => r.test(before))) continue;
        if (ALLOWED.some((r) => r.test(s))) continue;
        failures++;
        console.log(`FAIL ${rel}:${i + 1}  «${m[0]}»  → ${advice}`);
      }

      for (const [re, advice] of NAME_PROMISE) {
        const m = re.exec(s);
        if (!m) continue;
        failures++;
        console.log(`FAIL ${rel}:${i + 1}  «${m[0]}»  → ${advice}`);
      }

      for (const [re, advice] of isWorker ? [] : UNAVAILABILITY) {
        const m = re.exec(s);
        if (!m) continue;
        warnings++;
        console.log(`warn ${rel}:${i + 1}  «${m[0]}» (${advice}) — true today, revisit the day it opens`);
      }
    }
  });
}

// The payout arithmetic on the site is generated from daysToFirstPayout() in _worker.js. If a rule
// changes in the app and nobody regenerates the site, the site keeps publishing the old number —
// so the gate that ships the site is where the two are compared. See scripts/site-numbers.mjs.
if (!process.env.DEPLOY_APP_ONLY) {
  const { checkNumbers } = await import("./site-numbers.mjs");
  if (!checkNumbers(SITE)) {
    console.log("FAIL the site's payout arithmetic disagrees with the app. Nothing was deployed.");
    process.exit(1);
  }
}

if (!checked) {
  console.log(`FAIL no pages found under ${SITE}`);
  process.exit(1);
}
if (failures) {
  console.log(`\n${failures} sentence(s) claim the system is up, or promise a real user's name. Nothing was deployed.`);
  process.exit(1);
}
console.log(`ok: ${checked} files, no state or name claims${warnings ? ` (${warnings} unavailability note(s) above)` : ""}`);
