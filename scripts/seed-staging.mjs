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

// Two accounts on purpose: one under the payout minimum so the refusal is exercised, one over it so
// the payout path itself can be walked. Both are marked by "seed-test" in the address and by status qa.
const ACCOUNTS = [
  { email: "seed-test@mintkash.test", phone: "01000000009", code: "111111", piasters: 900, ref: "SEEDMK", note: "below the 50 EGP minimum, cannot withdraw" },
  // 200 EGP, not 100: a 50 EGP first payout leaves 150, so a second request of 100 EGP gets past the
  // 100 EGP minimum and the available balance and can only fail on the 24-hour rule. At 100 EGP the
  // second attempt would be refused by the minimum instead, which proves the wrong rule.
  { email: "seed-payout@mintkash.test", phone: "01000000008", code: "222222", piasters: 20000, ref: "SEEDPO", note: "200 EGP, can request a payout and still clear the second minimum", resetWithdrawals: true },
];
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

for (const a of ACCOUNTS) {
  let rows = await d1("SELECT id FROM users WHERE email=?", [a.email]);
  let id = rows[0] && rows[0].id;
  if (!id) {
    await d1("INSERT INTO users(email,phone,email_verified,status,created_at,ref_code) VALUES(?,?,1,'qa',?,?)",
      [a.email, a.phone, now, a.ref]);
    rows = await d1("SELECT id FROM users WHERE email=?", [a.email]);
    id = rows[0].id;
    console.log(`created user ${id} (${a.email})`);
  } else {
    console.log(`user ${id} (${a.email}) already there`);
  }

  // The payout fixture has to be usable every time: clear the requests a previous walk left behind,
  // and put the balance back where the fixture says it is.
  if (a.resetWithdrawals) {
    await d1("DELETE FROM withdrawals WHERE user_id=?", [id]);
    console.log("  cleared earlier payout requests");
  }
  const bal = await d1("SELECT COALESCE(SUM(delta),0) AS b FROM ledger WHERE user_id=?", [id]);
  const have = Number(bal[0].b || 0);
  if (have !== a.piasters) {
    await d1("INSERT INTO ledger(user_id,delta,kind,ref,created_at) VALUES(?,?,?,?,?)", [id, a.piasters - have, "adjust", "seed-test", now]);
    console.log(`  balance set to ${(a.piasters / 100).toFixed(2)} EGP`);
  }

  // The verify step uses the newest unused code, so any signup attempt in between would shadow the
  // fixed one. Clear the stale ones and re-arm the known code every time this runs.
  await d1("DELETE FROM email_codes WHERE user_id=? AND used=0", [id]);
  const expires = new Date(Date.now() + 3650 * 86400000).toISOString();
  await d1("INSERT INTO email_codes(user_id,code_hash,expires_at,used,attempts,created_at) VALUES(?,?,?,0,0,?)",
    [id, sha256(a.code), expires, now]);
  console.log("  re-armed the fixed login code");

  const check = await d1(
    "SELECT u.id,u.email,u.status,(SELECT COALESCE(SUM(delta),0) FROM ledger WHERE user_id=u.id) AS piasters FROM users u WHERE u.email=?",
    [a.email]
  );
  console.log(`  ${a.note}: ${JSON.stringify(check[0])}  code ${a.code}`);
}
console.log("\nlog in at https://mintkash-staging.pages.dev/signup with either address and its code.");
