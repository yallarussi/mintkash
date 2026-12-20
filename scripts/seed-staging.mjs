#!/usr/bin/env node
/**
 * Seed one clearly-marked test account in the STAGING database.
 *
 * The app lane's game tests need a signed-in session and staging has no usable account. This
 * creates one, once, with a login that always works and a balance too small to withdraw.
 *
 *   node scripts/seed-staging.mjs
 *
 * Needs: CF_API_TOKEN, CF_ACCOUNT_ID, STAGING_D1_ID
 *
 * The account:
 *   email  seed-test@mintkash.test     (the "test" in the address is the marker)
 *   code   111111                      (a fixed, non-expiring login code; staging only)
 *   phone  01000000009
 *   status qa                          (hidden from the public proofs page)
 *   balance 9.00 EGP                   (below the 50 EGP first-withdrawal minimum, so no payout)
 */
import { createHash } from "node:crypto";

const ACCOUNT = process.env.CF_ACCOUNT_ID;
const DB = process.env.STAGING_D1_ID;
const TOKEN = process.env.CF_API_TOKEN;
if (!ACCOUNT || !DB || !TOKEN) {
  console.error("need CF_API_TOKEN, CF_ACCOUNT_ID and STAGING_D1_ID");
  process.exit(2);
}

const EMAIL = "seed-test@mintkash.test";
const PHONE = "01000000009";
const CODE = "111111";
const BALANCE_PIASTERS = 900; // 9 EGP, under the 50 EGP minimum
const now = new Date().toISOString();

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

let rows = await d1("SELECT id FROM users WHERE email=?", [EMAIL]);
let id = rows[0] && rows[0].id;
if (!id) {
  await d1(
    "INSERT INTO users(email,phone,email_verified,status,created_at,ref_code) VALUES(?,?,1,'qa',?,'SEEDMK')",
    [EMAIL, PHONE, now]
  );
  rows = await d1("SELECT id FROM users WHERE email=?", [EMAIL]);
  id = rows[0].id;
  console.log(`created user ${id}`);
} else {
  console.log(`user ${id} already there`);
}

const bal = await d1("SELECT COALESCE(SUM(delta),0) AS b FROM ledger WHERE user_id=?", [id]);
if (Number(bal[0].b || 0) < BALANCE_PIASTERS) {
  await d1("INSERT INTO ledger(user_id,delta,kind,ref,created_at) VALUES(?,?,?,?,?)", [
    id, BALANCE_PIASTERS - Number(bal[0].b || 0), "adjust", "seed-test", now,
  ]);
  console.log("topped the balance up to 9.00 EGP");
}

const codes = await d1("SELECT id FROM email_codes WHERE user_id=? AND used=0", [id]);
if (!codes.length) {
  const expires = new Date(Date.now() + 3650 * 86400000).toISOString();
  await d1("INSERT INTO email_codes(user_id,code_hash,expires_at,used,attempts,created_at) VALUES(?,?,?,0,0,?)", [
    id, sha256(CODE), expires, now,
  ]);
  console.log("installed the fixed login code");
}

const check = await d1(
  "SELECT u.id,u.email,u.status,(SELECT COALESCE(SUM(delta),0) FROM ledger WHERE user_id=u.id) AS piasters FROM users u WHERE u.email=?",
  [EMAIL]
);
console.log("seeded:", JSON.stringify(check[0]));
console.log(`\nlog in at https://mintkash-staging.pages.dev/signup with ${EMAIL} and code ${CODE}`);
