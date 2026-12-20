#!/usr/bin/env node
/**
 * Rate-limit checks for the login-code flow.
 *
 * These cannot run against the same database as the functional suite: the suite signs up several
 * accounts from one network, which is exactly what the network cap counts, so it would exhaust the
 * budget before the checks began. So the gate deploys a preview build of the staging project that is
 * bound to its own empty database with the caps turned down (2 per account, 3 per network), runs this
 * against it, and never touches the database the functional suite uses.
 *
 *   CAPS_URL=https://caps-check.mintkash-staging.pages.dev \
 *   CF_API_TOKEN=... CF_ACCOUNT_ID=... CAPS_D1_ID=... node tests/caps.mjs
 */
import { createHash } from "node:crypto";

const BASE = (process.env.CAPS_URL || "").replace(/\/+$/, "");
const ACCOUNT = process.env.CF_ACCOUNT_ID;
const DB = process.env.CAPS_D1_ID;
const TOKEN = process.env.CF_API_TOKEN;
const PER_ACCOUNT = Number(process.env.CAPS_PER_ACCOUNT || 2);
const PER_IP = Number(process.env.CAPS_PER_IP || 3);
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

if (!BASE || !ACCOUNT || !DB || !TOKEN) {
  console.error("need CAPS_URL, CF_API_TOKEN, CF_ACCOUNT_ID and CAPS_D1_ID");
  process.exit(2);
}

let failures = 0;
let checks = 0;
function check(name, ok, detail = "") {
  checks += 1;
  if (ok) console.log(`PASS  ${name}`);
  else { failures += 1; console.log(`FAIL  ${name}${detail ? "  —  " + detail : ""}`); }
}

async function d1(sql, params = []) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${DB}/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sql, params }),
  });
  const j = await res.json();
  if (!j.success) throw new Error("D1: " + JSON.stringify(j.errors));
  return (j.result && j.result[0] && j.result[0].results) || [];
}

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const rnd = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join("");

async function signup(email, phone, { query = "", headers = {} } = {}) {
  const res = await fetch(BASE + "/api/signup" + query, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": UA, ...headers },
    body: new URLSearchParams({ email, phone, "cf-turnstile-response": "" }).toString(),
    redirect: "manual",
  });
  const text = await res.text();
  return { status: res.status, text };
}

// The caps are counted from rows in this database, so a second run inside the same hour would start
// with the network budget already spent. The database exists only for these checks, so empty it first.
await d1("DELETE FROM email_codes");
await d1("DELETE FROM users");
await d1("DELETE FROM events");

console.log(`MintKash login-code caps against ${BASE} (account ${PER_ACCOUNT}/hour, network ${PER_IP}/hour)\n`);

// 1. The network cap: each new signup sends one code from this network.
const made = [];
for (let i = 0; i < PER_IP; i++) {
  const email = `caps-${uniq()}@mintkash.test`;
  const phone = "016" + rnd(8);
  const r = await signup(email, phone);
  made.push({ email, phone });
  check(`signup ${i + 1} of ${PER_IP} from this network is allowed`, r.status === 200 && r.text.includes('name="code"'), `status ${r.status}`);
}

const over = await signup(`caps-${uniq()}@mintkash.test`, "016" + rnd(8));
check(`signup ${PER_IP + 1} from this network is refused`, over.status === 429, `status ${over.status}`);
check("the refusal says why, in words", /طلبات كتير|Too many requests/.test(over.text), over.text.slice(0, 120));

// 2. Nothing a request carries can raise the cap: the values come from the worker's configuration.
const spoof = await signup(`caps-${uniq()}@mintkash.test`, "016" + rnd(8), {
  query: `?CODE_PER_IP_HOUR=9999&CODE_PER_ACCOUNT_HOUR=9999`,
  headers: { "x-code-per-ip-hour": "9999", "x-code-per-account-hour": "9999" },
});
check("a request cannot raise the cap by asking", spoof.status === 429, `status ${spoof.status}`);

// 2b. Each refusal is recorded, because the watcher can only count what the app writes down. A 429 with
// no row behind it is a refusal nobody will ever hear about.
const reasonsNow = async () => {
  const rows = await d1("SELECT meta FROM events WHERE name='code_refused' ORDER BY id DESC LIMIT 50");
  return rows.map((r) => { try { return JSON.parse(r.meta || "{}").reason; } catch (_) { return null; } });
};
const netReasons = await reasonsNow();
check("the network refusal is recorded with its reason", netReasons.includes("ip_cap"), netReasons.join(",") || "no rows");

// 3. The per-account cap. Age the account's codes out of the 60-second window and up to the cap,
//    so the next request for that account is refused by the account ceiling itself.
const first = made[0];
const uid = (await d1("SELECT id FROM users WHERE email=?", [first.email]))[0].id;
await d1("DELETE FROM email_codes WHERE user_id=?", [uid]);
const old = new Date(Date.now() - 5 * 60000).toISOString();
const expires = new Date(Date.now() + 600000).toISOString();
for (let i = 0; i < PER_ACCOUNT; i++) {
  await d1("INSERT INTO email_codes(user_id,code_hash,expires_at,used,attempts,created_at) VALUES(?,?,?,0,0,?)",
    [uid, sha256("000000"), expires, old]);
}
const perAccount = await signup(first.email, first.phone);
check(`a ${PER_ACCOUNT + 1}rd+ code for one account inside the hour is refused`, perAccount.status === 429, `status ${perAccount.status}`);
check("that refusal names the account, not the network", /الحساب|this account/.test(perAccount.text), perAccount.text.slice(0, 140));
const acctReasons = await reasonsNow();
check("the account refusal is recorded with its reason", acctReasons.includes("account_cap"), acctReasons.join(",") || "no rows");

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures) { console.log("\nFAILED: the caps do not behave as documented. Do not deploy."); process.exit(1); }
console.log("\nOK: the login-code caps hold, and configuration cannot be raised from a request.");
