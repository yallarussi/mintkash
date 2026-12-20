#!/usr/bin/env node
/**
 * mintkash.com copy gate.
 *
 * The site promises money, so a sentence that states a temporary condition is a sentence that
 * becomes a lie the first time a door closes. "التسجيل مفتوح" was true until the origin started
 * answering 404 and then it was false for hours, on every page, in the footer.
 *
 * This gate fails the build when a page asserts a state that can change. Say what the thing IS
 * ("التسجيل مجاني، من غير بطاقة") not what it is doing right now.
 *
 * Run before any deploy of site/:
 *   node scripts/site-check.mjs
 * Exit 0 = clean, 1 = a page says something that will not survive the door closing.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SITE = process.argv[2] || "site";

// Assertions about a switch that can be turned off. Each entry: [phrase, what to say instead].
const BANNED = [
  ["التسجيل مفتوح", "قول إن التسجيل مجاني، مش إنه مفتوح"],
  ["السحب مفتوح", "قول إن السحب من 50 جنيه، مش إنه مفتوح"],
  ["مفتوحين", "قول إن التسجيل مجاني والسحب من 50 جنيه"],
  ["متاح دلوقتي", "قول إيه المتاح، مش إنه متاح دلوقتي"],
  ["شغال دلوقتي", "قول إيه اللي بيعمله، مش إنه شغال دلوقتي"],
  ["التسجيل مقفول", "الحالة دي بتتغير؛ استخدم جملة عن خاصية"],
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

let failures = 0;
let checked = 0;
for (const file of walk(SITE)) {
  checked++;
  const text = readFileSync(file, "utf8");
  const lines = text.split("\n");
  for (const [phrase, advice] of BANNED) {
    lines.forEach((line, i) => {
      if (line.includes(phrase)) {
        failures++;
        console.log(`FAIL ${relative(process.cwd(), file)}:${i + 1}  «${phrase}»  → ${advice}`);
      }
    });
  }
}
if (!checked) {
  console.log(`FAIL no pages found under ${SITE}`);
  process.exit(1);
}
if (failures) {
  console.log(`\n${failures} sentence(s) state a condition that can change. Nothing was deployed.`);
  process.exit(1);
}
console.log(`ok: ${checked} pages, no state claims`);
