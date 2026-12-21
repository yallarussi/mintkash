#!/usr/bin/env node
/**
 * الفهرسات اللي الـworker بيعملها وقت التشغيل لازم تكون موجودة في db/schema.sql كمان.
 *
 * ليه: فيه مسارين بيبنوا قاعدة بيانات. الـworker بيعمل الجداول والفهارس بنفسه أول ما
 * يشتغل، و db/schema.sql بيبني قاعدة من الصفر (بيئة جديدة، نسخة، اختبار). لو فهرس
 * موجود في واحد ومش في التاني، القاعدة اللي بتتبني من الملف بتطلع من غير الحماية —
 * وده بيفشل في صمت: مفيش خطأ، الحماية ببساطة مش موجودة.
 *
 * ده اللي حصل فعلًا: withdrawals_one_per_day كان بيتعمل قبل الـALTER اللي بيضيف عمود
 * day (e599f26)، وكان ناقص من schema.sql (2d65073)، وledger_withdraw_once و
 * ledger_game_once لسه ناقصين من الملف.
 *
 *   node scripts/check-schema-parity.mjs
 */
import { readFileSync } from "node:fs";

const RE = /CREATE\s+(UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+([a-z_]+)/gi;

function indexes(text) {
  const out = new Map();
  for (const m of text.matchAll(RE)) out.set(m[2], Boolean(m[1]));
  return out;
}

const schema = indexes(readFileSync("db/schema.sql", "utf8"));
const worker = indexes(readFileSync("_worker.js", "utf8"));

const missing = [...worker.keys()].filter((k) => !schema.has(k));
const extra = [...schema.keys()].filter((k) => !worker.has(k));

console.log(`schema.sql indexes: ${schema.size} | _worker.js indexes: ${worker.size}`);
if (missing.length) {
  console.log("in _worker.js but not in schema.sql:");
  for (const k of missing) console.log(`  - ${k}`);
}
if (extra.length) {
  console.log("in schema.sql but not in _worker.js (check by hand):");
  for (const k of extra) console.log(`  - ${k}`);
}
if (missing.length || extra.length) {
  console.log("FAIL: a database built from schema.sql would not carry every guard");
  process.exit(1);
}
console.log("OK: every index the worker creates is in schema.sql too");
