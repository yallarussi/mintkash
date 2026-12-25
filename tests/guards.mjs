#!/usr/bin/env node
/**
 * MintKash guard tests: the refusals, proven by trying to do the wrong thing.
 *
 * Every other suite in this repo asks "does the happy path work?". This one asks the opposite:
 * can a forged completion credit an account, can a second account on the same phone exist, can a
 * payout skip review, can a request exceed a limit. Each check does the wrong thing on purpose and
 * passes only when the worker refuses it AND leaves a row that says so.
 *
 * It runs the real `_worker.js` in this process against a temporary SQLite database
 * (tests/harness.mjs). No network, no Cloudflare, no staging, no production, no D1 token.
 *
 *   node tests/guards.mjs
 */
import { makeEnv, newUser, trSign, uniq, rnd } from "./harness.mjs";
import { GAMES } from "../_worker.js";
import { readFileSync } from "node:fs";

let failures = 0;
let checks = 0;
function check(name, ok, detail = "") {
  checks += 1;
  if (ok) console.log(`PASS  ${name}`);
  else { failures += 1; console.log(`FAIL  ${name}${detail ? "  —  " + detail : ""}`); }
  return ok;
}
function section(title) { console.log(`\n-- ${title}`); }

const BASE = "https://app.mintkash.test";
const postback = (env, params, secret) => {
  const u = new URL(BASE + "/api/theoremreach/postback");
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  const url = u.toString();
  return secret ? trSign(secret, url) : url;
};
const credit = (h, userId, points) =>
  h.call(postback(h.env, { transaction_id: "g-" + uniq(), reward: points, partner_id: "26329", user_id: userId }, h.env.TR_SECRET_KEY).replace(BASE, ""));

// ------------------------------------------------------------------ 1. proof of completion
{
  section("proof of completion: nothing is credited without a provider proof");
  const h = makeEnv({ TR_MAX_POINTS: "100000", TR_DAILY_POINTS_CAP: "500000" });
  const a = await newUser(h, "proof");

  const before = (await h.call("/api/v1/balance", { jar: a.jar })).json;

  const good = await credit(h, a.id, 100);
  check("a signed postback with a transaction id credits",
    good.status === 200 && good.json && good.json.status === "credited", JSON.stringify(good.json));
  const afterGood = (await h.call("/api/v1/balance", { jar: a.jar })).json;
  check("and the balance moved by exactly the reward", afterGood.available - before.available === 300,
    `${before.available} -> ${afterGood.available}`);

  const balBeforeBad = afterGood.available;
  const unsigned = await h.call(postback(h.env, { transaction_id: "forged-" + uniq(), reward: 500, partner_id: "26329", user_id: a.id }).replace(BASE, ""));
  check("an unsigned postback is refused", unsigned.status === 403, `status ${unsigned.status}`);

  const badSig = await h.call((postback(h.env, { transaction_id: "forged2-" + uniq(), reward: 500, partner_id: "26329", user_id: a.id }, "wrong-secret")).replace(BASE, ""));
  check("a postback signed with the wrong secret is refused", badSig.status === 403, `status ${badSig.status}`);

  const dbg = await h.call(postback(h.env, { transaction_id: "dbg-" + uniq(), reward: 500, partner_id: "26329", user_id: a.id, debug: "true" }, h.env.TR_SECRET_KEY).replace(BASE, ""));
  check("a debug postback is refused, not quietly accepted",
    dbg.json && dbg.json.status === "rejected" && dbg.json.reason === "debug", JSON.stringify(dbg.json));
  const dbgRow = h.one("SELECT meta FROM events WHERE name='tr_postback_rejected' ORDER BY id DESC LIMIT 1");
  check("and the debug refusal is written down with its reason", !!dbgRow && /"debug"/.test(dbgRow.meta || ""), dbgRow && dbgRow.meta);

  const noTx = await h.call(postback(h.env, { reward: 700, partner_id: "26329", user_id: a.id }, h.env.TR_SECRET_KEY).replace(BASE, ""));
  check("a signed postback with an empty transaction id is refused", noTx.status === 400, `status ${noTx.status}`);
  const orphan = h.one("SELECT reason FROM tr_orphans WHERE reason='missing_transaction_id' ORDER BY id DESC LIMIT 1");
  check("and it is parked with the reason, not dropped", !!orphan, JSON.stringify(orphan));

  const balAfterBad = (await h.call("/api/v1/balance", { jar: a.jar })).json;
  check("none of the refused calls moved the balance", balAfterBad.available === balBeforeBad,
    `${balBeforeBad} -> ${balAfterBad.available}`);

  // A caller inside the worker cannot credit without a proof either: the one door refuses.
  const direct = await h.call("/api/health");
  check("health is up while the guard tests run", direct.status === 200 && direct.json.ok === true, JSON.stringify(direct.json).slice(0, 120));

  // CPX: same rule, different secret.
  const cpxUrl = (params) => {
    const u = new URL(BASE + "/api/cpx/postback");
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
    return u.toString();
  };
  const cpxBad = await h.call(cpxUrl({ status: "1", trans_id: "cpx-" + uniq(), user_id: a.id, amount_local: "5", hash: "deadbeef" }).replace(BASE, ""));
  check("a CPX postback with a wrong hash is refused", cpxBad.status === 403, `status ${cpxBad.status}`);
  const cpxRow = h.one("SELECT meta FROM events WHERE name='cpx_postback_rejected' ORDER BY id DESC LIMIT 1");
  check("and the CPX refusal is recorded with its reason", !!cpxRow && /bad_hash/.test(cpxRow.meta || ""), cpxRow && cpxRow.meta);

  h.close();
}

// ------------------------------------------------------------------ 1b. unknown shapes are not outages
{
  section("callbacks in shapes we did not expect answer, they do not crash");
  // A brand-new database is the honest test: it is the state where a missing table turns an
  // unexpected callback into a 500, and a 500 tells the provider to retry for a week.
  const h = makeEnv();
  const signed = (params, secret) => trSign(secret, `${BASE}/api/theoremreach/postback?${new URLSearchParams(params)}`);
  const shapes = [
    ["no transaction id", signed({ reward: "100", partner_id: "26329" }, h.env.TR_SECRET_KEY)],
    ["no reward", signed({ transaction_id: "s1", partner_id: "26329" }, h.env.TR_SECRET_KEY)],
    ["reward is text", signed({ transaction_id: "s2", reward: "abc", partner_id: "26329" }, h.env.TR_SECRET_KEY)],
    ["unknown user", signed({ transaction_id: "s3", reward: "100", partner_id: "26329", user_id: "999999" }, h.env.TR_SECRET_KEY)],
    ["wrong partner", signed({ transaction_id: "s4", reward: "100", partner_id: "1" }, h.env.TR_SECRET_KEY)],
  ];
  for (const [name, url] of shapes) {
    const r = await h.call(url.replace(BASE, ""));
    check(`a callback with ${name} is answered, not crashed`, r.status < 500, `status ${r.status} ${r.text.slice(0, 80)}`);
  }
  const cpx = await h.call("/api/cpx/postback?status=1&trans_id=&user_id=&amount_local=5&hash=x");
  check("a CPX callback with empty ids is answered, not crashed", cpx.status < 500, `status ${cpx.status}`);
  const events = await h.call("/api/theoremreach/events?enc_salt=x");
  check("an events callback with no body is answered, not crashed", events.status < 500, `status ${events.status}`);
  const health = await h.call("/api/health");
  check("and the database is still healthy afterwards", health.json && health.json.ok === true, JSON.stringify(health.json).slice(0, 100));
  h.close();
}

// ------------------------------------------------------------------ 2. one account per person
{
  section("one account per person: the phone is unique, the device is a second line");
  const h = makeEnv({ TR_MAX_POINTS: "100000", TR_DAILY_POINTS_CAP: "500000" });
  const a = await newUser(h, "dev1", { ip: "41.65.1.1" });
  const deviceCookie = a.jar.mk_d;
  check("the first account is created", !!a.id && !!deviceCookie, `id=${a.id} cookie=${!!deviceCookie}`);

  // A second person on the same phone (shared household device) is allowed: that is real in Egypt.
  const b = await newUser(h, "dev2", { jar: { mk_d: deviceCookie }, ip: "41.65.1.1" });
  check("a second account on the same device is allowed", !!b.id, `id=${b.id}`);

  // The third on the same device is refused, and the refusal is visible.
  const third = await h.call("/api/signup", {
    method: "POST", form: { email: `dev3-${uniq()}@mintkash.test`, phone: "010" + rnd(8), "cf-turnstile-response": "" },
    jar: { mk_d: deviceCookie }, ip: "41.65.1.1",
  });
  check("a third account on one device is refused", third.status === 429, `status ${third.status}`);
  const refusedRow = h.one("SELECT meta FROM events WHERE name='signup_refused' AND meta LIKE '%device_cap%' ORDER BY id DESC LIMIT 1");
  check("and the device refusal is recorded for a human to review", !!refusedRow, refusedRow && refusedRow.meta);

  // The phone number is what actually stops a second account.
  const samePhone = await h.call("/api/signup", {
    method: "POST", form: { email: `other-${uniq()}@mintkash.test`, phone: a.phone, "cf-turnstile-response": "" },
    ip: "41.65.9.9",
  });
  const countAfter = h.one("SELECT COUNT(*) AS c FROM users WHERE phone=?", a.phone);
  check("the same phone number never becomes a second account", countAfter.c === 1, `rows with that phone: ${countAfter.c}`);
  check("and the attempt is answered by the sign-in route, not a dead end",
    samePhone.status === 200 && /name="code"|\*\*\*@/.test(samePhone.text), `status ${samePhone.status}`);

  // Referral attribution: same device AND same address is the same person; either alone is not.
  const inviter = await newUser(h, "inv", { ip: "41.65.2.2" });
  const selfRef = await h.call("/api/signup", {
    method: "POST", form: { email: `self-${uniq()}@mintkash.test`, phone: "010" + rnd(8), "cf-turnstile-response": "" },
    jar: { mk_ref: inviter.refCode, mk_d: inviter.jar.mk_d }, ip: "41.65.2.2",
  });
  const selfId = h.one("SELECT id, referred_by FROM users WHERE email LIKE 'self-%@mintkash.test' ORDER BY id DESC LIMIT 1");
  check("a referral from the same device and the same address is not attributed",
    !!selfId && selfId.referred_by === null, JSON.stringify(selfId));
  const selfSkip = h.one("SELECT meta FROM events WHERE name='referral_skipped' AND meta LIKE '%same_device_and_ip%' ORDER BY id DESC LIMIT 1");
  check("and it is recorded as same_device_and_ip", !!selfSkip, selfSkip && selfSkip.meta);

  // Same address only: CGNAT and shared towers make this normal. Pay it, and flag it.
  const c = await newUser(h, "cg1", { ip: "41.65.3.3" });
  const sameIpOnly = await h.call("/api/signup", {
    method: "POST", form: { email: `cg2-${uniq()}@mintkash.test`, phone: "010" + rnd(8), "cf-turnstile-response": "" },
    jar: { mk_ref: c.refCode }, ip: "41.65.3.3",
  });
  const cgRow = h.one("SELECT id, referred_by FROM users WHERE email LIKE 'cg2-%@mintkash.test' ORDER BY id DESC LIMIT 1");
  check("a referral from the same address alone is still attributed",
    !!cgRow && cgRow.referred_by === c.id, JSON.stringify(cgRow));
  const flagged = h.one("SELECT meta FROM events WHERE name='referral_flagged' AND meta LIKE '%\"ip\"%' ORDER BY id DESC LIMIT 1");
  check("and it is flagged for review instead of refused", !!flagged, flagged && flagged.meta);

  h.close();
}

// ------------------------------------------------------------------ 2b. a flag somebody counts
{
  section("referral flags: one network cannot pay referrals all day unnoticed");
  // This section is about the referral ceiling, so the signup-per-network cap is raised for it: with
  // the production value the accounts would be refused before a referral could be credited.
  const h = makeEnv({ TR_MAX_POINTS: "100000", TR_DAILY_POINTS_CAP: "500000", SIGNUP_IP_CAP: "1000", CODE_PER_IP_HOUR: "1000" });
  const netIp = "41.65.77.77";
  const cap = 20;                       // LIMITS.referral.perNetworkPerDay
  const inviters = [await newUser(h, "invA", { ip: "41.65.88.1" }), await newUser(h, "invB", { ip: "41.65.88.2" })];
  const referees = [];
  // Two inviters, so the per-inviter monthly cap (20) is not what stops the run: the network is.
  for (let i = 0; i < cap + 5; i++) {
    const inviter = inviters[i % 2];
    const r = await newUser(h, `ref${i}`, { jar: { mk_ref: inviter.refCode }, ip: netIp });
    referees.push(r);
  }
  check("every referee account was created", referees.length === cap + 5, `created ${referees.length}`);

  for (const r of referees) await credit(h, r.id, 100);

  const earned = h.one("SELECT COUNT(*) AS c FROM referrals WHERE amount > 0");
  const held = h.one("SELECT COUNT(*) AS c FROM referrals WHERE amount = 0");
  check("only the network ceiling earns", earned.c === cap, `earned ${earned.c}, cap ${cap}`);
  check("the rest are held, not silently dropped", held.c === 5, `held ${held.c}`);
  const heldEvent = h.one("SELECT meta FROM events WHERE name='referral_held' ORDER BY id DESC LIMIT 1");
  check("the hold is recorded with the network and the count", !!heldEvent && /41\.65\.77\.77/.test(heldEvent.meta || ""), heldEvent && heldEvent.meta);

  const paidReferralRows = h.one("SELECT COUNT(*) AS c FROM ledger WHERE kind='referral'");
  check("an earned referral is not money yet", paidReferralRows.c === 0, `ledger referral rows ${paidReferralRows.c}`);
  const unpaid = h.one("SELECT COUNT(*) AS c FROM referrals WHERE amount > 0 AND credited_at IS NULL");
  check("and it waits, recorded, for the invitee's first payout", unpaid.c === cap, `waiting ${unpaid.c}`);

  // The invitee takes their first payout: that is when the bonus becomes money, for both sides.
  const invitee = referees[0];
  const inviter = inviters[0];
  await credit(h, invitee.id, 25000);
  const req = await h.call("/api/withdraw", {
    method: "POST", jar: invitee.jar,
    form: { amount: "50", method: "instapay", wallet: `${invitee.phone}@instapay`, full_name: "Referral Invitee" },
  });
  check("the invitee's first payout is accepted", req.status === 303 && /ok=1/.test(req.location || ""), `${req.status} ${req.location}`);
  const wRow = h.one("SELECT * FROM withdrawals WHERE user_id=? ORDER BY id DESC LIMIT 1", invitee.id);
  const invBefore = h.one("SELECT COALESCE(SUM(delta),0) AS b FROM ledger WHERE user_id=?", inviter.id).b;
  await h.call("/admin", { method: "POST", headers: { "x-admin-token": h.env.ADMIN_TOKEN }, form: { action: "approve", id: String(wRow.id) } });
  const balBeforePay = h.one("SELECT COALESCE(SUM(delta),0) AS b FROM ledger WHERE user_id=?", inviter.id).b;
  check("approving the payout still pays no referral", balBeforePay === invBefore, `${invBefore} -> ${balBeforePay}`);
  await h.call("/admin", { method: "POST", headers: { "x-admin-token": h.env.ADMIN_TOKEN }, form: { action: "pay", id: String(wRow.id), paid_ref: "TRX-REF-" + uniq() } });
  const invAfter = h.one("SELECT COALESCE(SUM(delta),0) AS b FROM ledger WHERE user_id=?", inviter.id).b;
  check("paying the invitee pays the inviter's bonus", invAfter - invBefore === 250 * 3, `${invBefore} -> ${invAfter}`);
  const refRow = h.one("SELECT credited_at FROM referrals WHERE referee_id=?", invitee.id);
  check("and the referral row is marked paid", !!refRow && !!refRow.credited_at, JSON.stringify(refRow));

  // Paying again must not pay the referral twice.
  await h.call("/admin", { method: "POST", headers: { "x-admin-token": h.env.ADMIN_TOKEN }, form: { action: "pay", id: String(wRow.id), paid_ref: "TRX-REF2-" + uniq() } });
  const invAfter2 = h.one("SELECT COALESCE(SUM(delta),0) AS b FROM ledger WHERE user_id=?", inviter.id).b;
  check("a second pay click pays no second bonus", invAfter2 === invAfter, `${invAfter} -> ${invAfter2}`);

  const admin = await h.call("/admin", { headers: { "x-admin-token": h.env.ADMIN_TOKEN } });
  check("the admin panel groups the network so the pattern is visible", admin.text.includes("41.65.77.77"), "network missing from the panel");
  h.close();
}

// ------------------------------------------------- 2b0. the login ceiling is a number, not a hole
{
  section("login codes: the network ceiling exists and is sized for CGNAT (60/hour), not removed");
  const h = makeEnv();
  const NET = "41.65.200.9";
  const u1 = await newUser(h, "lc1");
  const u2 = await newUser(h, "lc2");
  h.db.raw.prepare("DELETE FROM email_codes WHERE user_id IN (?,?)").run(u1.id, u2.id);
  h.db.raw.prepare("UPDATE users SET signup_ip=? WHERE id IN (?,?)").run(NET, u1.id, u2.id);

  const seed = (n) => {
    const hourAgo = new Date(Date.now() - 30 * 60_000).toISOString();
    for (let i = 0; i < n; i++) {
      h.db.raw.prepare("INSERT INTO users(email,phone,email_verified,created_at,signup_ip) VALUES(?,?,1,?,?)")
        .run(`lc-other${i}-${uniq()}@mintkash.test`, "011" + rnd(8), hourAgo, NET);
      const uid = h.one("SELECT id FROM users ORDER BY id DESC LIMIT 1").id;
      h.db.raw.prepare("INSERT INTO email_codes(user_id,code_hash,expires_at,used,attempts,created_at) VALUES(?,?,?,0,0,?)")
        .run(uid, "x".repeat(64), new Date(Date.now() + 600000).toISOString(), hourAgo);
    }
  };
  const askLogin = (u) => h.call("/api/signup", {
    method: "POST", form: { email: u.email, phone: u.phone, "cf-turnstile-response": "" }, ip: NET,
  });

  // 59 codes on the network: under 60, so a verified account signs in. At the old ceiling of 12 this
  // same request is a 429 - which is what a real person on a carrier CGNAT was getting.
  seed(59);
  const under = await askLogin(u1);
  check("a verified account signs in with 59 codes already on its network", under.status === 200,
    `status ${under.status} ${under.text.slice(0, 80)}`);

  // One more (60 total): the ceiling is a ceiling, not a removed check.
  seed(1);
  const over = await askLogin(u2);
  check("the 61st code on one network is refused for a login too", over.status === 429,
    `status ${over.status} ${over.text.slice(0, 80)}`);
  const refused = h.one("SELECT meta FROM events WHERE name='code_refused' ORDER BY id DESC LIMIT 1");
  const meta = refused ? JSON.parse(refused.meta) : {};
  check("the refusal records cap 60 and the login scope", meta.cap === 60 && meta.scope === "login",
    JSON.stringify(meta).slice(0, 120));

  // A new signup from that network is still refused by the signup ceiling (15/day), which is a
  // different number for a different thing.
  const fresh = await h.call("/api/signup", {
    method: "POST", form: { email: `fresh-${uniq()}@mintkash.test`, phone: "012" + rnd(8), "cf-turnstile-response": "" }, ip: NET,
  });
  check("a new signup from that network is still refused", fresh.status === 429, `status ${fresh.status}`);
  h.close();
}

// ------------------------------------------------------------------ 2b1. signing in is not a signup
{
  section("login codes: the network ceiling does not lock people out of their own accounts");
  const h = makeEnv();
  const a = await newUser(h, "login");
  // Twelve other codes from the same address in the last hour: a busy shared network (CGNAT), which
  // is normal in Egypt. The account is verified, so signing in must still work.
  const hourAgo = new Date(Date.now() - 30 * 60_000).toISOString();
  for (let i = 0; i < 15; i++) {
    h.db.raw.prepare("INSERT INTO users(email,phone,email_verified,created_at,signup_ip) VALUES(?,?,1,?,?)")
      .run(`other${i}-${uniq()}@mintkash.test`, "010" + rnd(8), hourAgo, "41.65.200.1");
    const uid = h.one("SELECT id FROM users ORDER BY id DESC LIMIT 1").id;
    h.db.raw.prepare("INSERT INTO email_codes(user_id,code_hash,expires_at,used,attempts,created_at) VALUES(?,?,?,0,0,?)")
      .run(uid, "x".repeat(64), new Date(Date.now() + 600000).toISOString(), hourAgo);
  }
  const login = await h.call("/api/signup", {
    method: "POST", form: { email: a.email, phone: a.phone, "cf-turnstile-response": "" }, ip: "41.65.200.1",
  });
  check("a verified account can still get a login code from a busy address",
    login.status === 200 && /name="code"|\*\*\*@/.test(login.text), `status ${login.status} ${login.text.slice(0, 90)}`);

  // A brand-new signup from that same address is still refused: the ceiling exists for that.
  const fresh = await h.call("/api/signup", {
    method: "POST", form: { email: `fresh-${uniq()}@mintkash.test`, phone: "010" + rnd(8), "cf-turnstile-response": "" }, ip: "41.65.200.1",
  });
  check("a new signup from that address is still refused by the network ceiling", fresh.status === 429, `status ${fresh.status}`);
  h.close();
}

// ------------------------------------------------------------------ 2b2. a failed code says why
{
  section("the code screen: a wrong or spent code says what happened, it does not come back empty");
  const h = makeEnv();
  const a = await newUser(h, "code");

  const again = await h.call("/api/verify", { method: "POST", form: { email: a.email, code: a.code, lang: "ar" } });
  check("a code that was already used says the account is confirmed", /متأكد|already been used/.test(again.text), again.text.slice(0, 120));
  check("and offers the way into the account", /href="\/app"/.test(again.text), "no link to /app");

  const wrong = await h.call("/api/verify", { method: "POST", form: { email: a.email, code: "000000", lang: "ar" } });
  // The account is verified already, so a wrong code still lands on the "already used" path only if
  // no unused row exists; a fresh signup creates one, which is what a second attempt looks like.
  check("a wrong code is answered with words, not a blank form", /مش صح|not right|متأكد|used/.test(wrong.text), wrong.text.slice(0, 120));

  // An account that has NOT confirmed yet: sign up, do not verify, then type a wrong code.
  const email = `unconfirmed-${uniq()}@mintkash.test`;
  const up = await h.call("/api/signup", { method: "POST", form: { email, phone: "010" + rnd(8), "cf-turnstile-response": "" } });
  check("the unconfirmed account got its code", /وضع التطوير|Dev mode/.test(up.text), up.text.slice(0, 100));
  const bad = await h.call("/api/verify", { method: "POST", form: { email, code: "111111", lang: "ar" } });
  check("a wrong code on an unconfirmed account names the attempts left", /فاضل|attempt\(s\) left/.test(bad.text), bad.text.slice(0, 140));
  check("and it does not show the empty form again", !/name="code"/.test(bad.text), "form shown again");
  h.close();
}

// ------------------------------------------------------------------ 2c. the address is an inbox
{
  section("email aliases: one inbox is one account");
  const h = makeEnv({ TR_MAX_POINTS: "100000", TR_DAILY_POINTS_CAP: "500000" });
  const base = `alias-${uniq()}`;
  const first = await h.call("/api/signup", {
    method: "POST", form: { email: `${base}+one@gmail.com`, phone: "010" + rnd(8), "cf-turnstile-response": "" },
  });
  const code = (first.text.match(/(?:وضع التطوير|Dev mode)[\s\S]{0,200}?(\d{6})/) || [])[1];
  check("the first alias creates an account", !!code, `status ${first.status}`);

  const second = await h.call("/api/signup", {
    method: "POST", form: { email: `${base}+two@gmail.com`, phone: "010" + rnd(8), "cf-turnstile-response": "" },
  });
  const rows = h.one("SELECT COUNT(*) AS c FROM users");
  check("a second alias of the same inbox does not create a second account", rows.c === 1, `users ${rows.c}`);
  check("and it is answered by the sign-in route", /name="code"|\*\*\*@/.test(second.text), `status ${second.status}`);

  const dots = await h.call("/api/signup", {
    method: "POST", form: { email: `${base}+three@googlemail.com`, phone: "010" + rnd(8), "cf-turnstile-response": "" },
  });
  const rows2 = h.one("SELECT COUNT(*) AS c FROM users");
  check("dots and googlemail are the same inbox too", rows2.c === 1, `users ${rows2.c}`);
  h.close();
}

// ------------------------------------------------------------------ 2d. first payout goes home
{
  section("first payout: the money has to land on the number the account signed up with");
  const h = makeEnv({ TR_MAX_POINTS: "100000", TR_DAILY_POINTS_CAP: "500000" });
  const a = await newUser(h, "wal");
  await credit(h, a.id, 25000);

  const away = await h.call("/api/withdraw", {
    method: "POST", jar: a.jar,
    form: { amount: "50", method: "instapay", wallet: `someone-${uniq()}@instapay`, full_name: "Wallet Test User" },
  });
  const awayMsg = decodeURIComponent(away.location || "");
  check("a first payout to another wallet is refused", away.status === 303 && /err=/.test(away.location || ""), `${away.status} ${awayMsg}`);
  check("the refusal names the number on the account", awayMsg.includes(a.phone), awayMsg);
  check("and nothing was recorded", h.one("SELECT COUNT(*) AS c FROM withdrawals").c === 0);

  const home = await h.call("/api/withdraw", {
    method: "POST", jar: a.jar,
    form: { amount: "50", method: "instapay", wallet: `${a.phone}@instapay`, full_name: "Wallet Test User" },
  });
  check("the first payout to the account number is accepted", home.status === 303 && /ok=1/.test(home.location || ""), `${home.status} ${home.location}`);

  // After the first payout is paid, another wallet is the person's own business.
  const row = h.one("SELECT * FROM withdrawals WHERE user_id=? ORDER BY id DESC LIMIT 1", a.id);
  await h.call("/admin", { method: "POST", headers: { "x-admin-token": h.env.ADMIN_TOKEN }, form: { action: "approve", id: String(row.id) } });
  await h.call("/admin", { method: "POST", headers: { "x-admin-token": h.env.ADMIN_TOKEN }, form: { action: "pay", id: String(row.id), paid_ref: "TRX-W-" + uniq() } });
  h.db.raw.prepare("UPDATE withdrawals SET created_at=?, day=? WHERE id=?").run(new Date(Date.now() - 2 * 86400_000).toISOString(), "2026-01-09", row.id);

  const second = await h.call("/api/withdraw", {
    method: "POST", jar: a.jar,
    form: { amount: "100", method: "instapay", wallet: `other-${uniq()}@instapay`, full_name: "Wallet Test User" },
  });
  check("after the first payout, another wallet is allowed", second.status === 303 && /ok=1/.test(second.location || ""), `${second.status} ${decodeURIComponent(second.location || "")}`);
  h.close();
}

// ------------------------------------------------------------------ 3. payout review queue
{
  section("payout review: the first payout waits for a human, and paying is a separate act");
  const h = makeEnv({ TR_MAX_POINTS: "100000", TR_DAILY_POINTS_CAP: "500000" });
  const a = await newUser(h, "pay");
  await credit(h, a.id, 5200);
  const bal = (await h.call("/api/v1/balance", { jar: a.jar })).json;
  check("the account is funded for a payout", bal.available >= 5000, `available ${bal.available}`);

  const req = await h.call("/api/withdraw", {
    method: "POST", jar: a.jar,
    form: { amount: "50", method: "instapay", wallet: `${a.phone}@instapay`, full_name: "Test User Name" },
  });
  check("a valid first request is accepted", req.status === 303 && /ok=1/.test(req.location || ""), `${req.status} ${req.location}`);
  const row = h.one("SELECT * FROM withdrawals ORDER BY id DESC LIMIT 1");
  check("the first payout lands in review, not in the payout queue", row && row.status === "review", row && row.status);
  check("the review reason is first_payout", row && /first_payout/.test(row.review_reason || ""), row && row.review_reason);
  check("it has a reference the user can quote", row && /^MK-\d{6}$/.test(row.public_ref || ""), row && row.public_ref);

  const page = await h.call("/withdraw", { jar: a.jar });
  check("the user sees the review state", /قيد المراجعة/.test(page.text), "no review label on the page");
  check("the user sees the reference", row && page.text.includes(row.public_ref), "reference missing from the page");

  const admin = await h.call("/admin", { headers: { "x-admin-token": h.env.ADMIN_TOKEN } });
  check("the admin panel shows the request with its reason", admin.status === 200 && /أول سحبة/.test(admin.text), `status ${admin.status}`);

  // Approving is not paying.
  const approve = await h.call("/admin", {
    method: "POST", headers: { "x-admin-token": h.env.ADMIN_TOKEN },
    form: { action: "approve", id: String(row.id) },
  });
  check("approving returns to the panel", approve.status === 303, `status ${approve.status}`);
  const approved = h.one("SELECT status FROM withdrawals WHERE id=?", row.id);
  check("approving moves the request to approved", approved.status === "approved", approved.status);
  const balAfterApprove = (await h.call("/api/v1/balance", { jar: a.jar })).json;
  check("approving moves no money", balAfterApprove.total === bal.total, `${bal.total} -> ${balAfterApprove.total}`);

  // Paying is the act that takes the money out, once.
  const payRef = "TRX-" + uniq();
  const pay = await h.call("/admin", {
    method: "POST", headers: { "x-admin-token": h.env.ADMIN_TOKEN },
    form: { action: "pay", id: String(row.id), paid_ref: payRef },
  });
  check("marking it paid returns to the panel", pay.status === 303, `status ${pay.status}`);
  const paid = h.one("SELECT status, paid_ref FROM withdrawals WHERE id=?", row.id);
  check("the payout is paid with its transfer reference", paid.status === "paid" && paid.paid_ref === payRef, JSON.stringify(paid));
  const balPaid = (await h.call("/api/v1/balance", { jar: a.jar })).json;
  check("paying takes the money out of the balance once", balPaid.total === bal.total - 5000, `${bal.total} -> ${balPaid.total}`);
  const userAfter = await h.call("/withdraw", { jar: a.jar });
  check("the user sees the transfer reference", userAfter.text.includes(payRef), "transfer reference missing");

  const payAgain = await h.call("/admin", {
    method: "POST", headers: { "x-admin-token": h.env.ADMIN_TOKEN },
    form: { action: "pay", id: String(row.id), paid_ref: "TRX-" + uniq() },
  });
  const balAgain = (await h.call("/api/v1/balance", { jar: a.jar })).json;
  check("a second pay click debits nothing", payAgain.status === 303 && balAgain.total === balPaid.total, `${balPaid.total} -> ${balAgain.total}`);

  // Paying a request that was never approved must not skip the review.
  const b = await newUser(h, "pay2");
  await credit(h, b.id, 5200);
  await h.call("/api/withdraw", {
    method: "POST", jar: b.jar,
    form: { amount: "50", method: "instapay", wallet: `${b.phone}@instapay`, full_name: "Second Test User" },
  });
  const bRow = h.one("SELECT * FROM withdrawals WHERE user_id=? ORDER BY id DESC LIMIT 1", b.id);
  const skip = await h.call("/admin", {
    method: "POST", headers: { "x-admin-token": h.env.ADMIN_TOKEN },
    form: { action: "pay", id: String(bRow.id), paid_ref: "SKIP-" + uniq() },
  });
  const bAfter = h.one("SELECT status FROM withdrawals WHERE id=?", bRow.id);
  check("a payout cannot be paid straight out of review", skip.status === 303 && bAfter.status === "review", bAfter.status);

  const decisions = h.sql("SELECT action FROM withdrawal_reviews ORDER BY id");
  check("every admin decision is recorded", decisions.length >= 3 && decisions.some((d) => d.action === "paid"),
    JSON.stringify(decisions));

  h.close();
}

// ------------------------------------------------------------------ 4. limits in one place
{
  section("limits: one place, and the refusal quotes the number the code reads");
  const h = makeEnv({ TR_MAX_POINTS: "100000", TR_DAILY_POINTS_CAP: "500000", TR_MAX_PER_HOUR: "2" });
  const a = await newUser(h, "lim");
  const health = await h.call("/api/health");
  const lim = health.json && health.json.limits;
  check("health reports the resolved limits", !!lim && !!lim.surveys && !!lim.withdrawals, JSON.stringify(lim).slice(0, 160));
  check("health counts the refusals, so a ceiling that closes on someone is visible",
    !!health.json.refusals24h && typeof health.json.refusals24h.signup_refused === "number",
    JSON.stringify(health.json.refusals24h));

  await credit(h, a.id, 10);
  await credit(h, a.id, 10);
  const third = await credit(h, a.id, 10);
  check("a completion over the hourly count is refused", third.json && third.json.status === "over_hourly_count", JSON.stringify(third.json));
  check("the refusal names the same cap health reports",
    third.json && third.json.cap === lim.surveys.maxPerHour, `refusal ${third.json && third.json.cap} vs health ${lim.surveys.maxPerHour}`);
  const parked = h.one("SELECT reason FROM tr_orphans WHERE reason='over_hourly_count' ORDER BY id DESC LIMIT 1");
  check("and the refused completion is parked, not lost", !!parked);

  const big = await newUser(h, "lim2");
  const overCap = await credit(h, big.id, lim.surveys.maxPointsPerPostback + 1);
  check("a single completion above the per-survey ceiling is refused", overCap.json && overCap.json.status === "over_cap", JSON.stringify(overCap.json));

  // Withdrawals: the daily rule and the weekly ceiling come from the same object.
  const w = await newUser(h, "lim3");
  await credit(h, w.id, 25000);
  const first = await h.call("/api/withdraw", {
    method: "POST", jar: w.jar, form: { amount: "50", method: "instapay", wallet: `${w.phone}@instapay`, full_name: "Limit Test User" },
  });
  check("the first request is accepted", first.status === 303 && /ok=1/.test(first.location || ""), `${first.status} ${first.location}`);
  // Same wallet on purpose: this check is about the daily rule, and a different wallet would also
  // trip the first-payout rule, so the refusal would name the wrong reason.
  const second = await h.call("/api/withdraw", {
    method: "POST", jar: w.jar, form: { amount: "50", method: "instapay", wallet: `${w.phone}@instapay`, full_name: "Limit Test User" },
  });
  const msg = decodeURIComponent(second.location || "");
  check("a second request the same day is refused by the daily rule",
    second.status === 303 && /24/.test(msg), msg || `status ${second.status}`);

  // A weekly ceiling, proven by moving the clock instead of waiting seven days.
  const old = new Date(Date.now() - 8 * 86400_000).toISOString();
  h.db.raw.prepare("UPDATE withdrawals SET created_at=? WHERE user_id=?").run(old, w.id);
  h.db.raw.prepare("UPDATE withdrawals SET day=? WHERE user_id=?").run("2026-01-01", w.id);
  // Each accepted request is moved eight days back, so the next attempt meets the weekly rule rather
  // than the daily one. That is the clock doing what seven days of waiting would do.
  let weeklyRefusal = null;
  for (let i = 0; i < lim.withdrawals.perWeek + 2 && !weeklyRefusal; i++) {
    const r = await h.call("/api/withdraw", {
      method: "POST", jar: w.jar, form: { amount: "100", method: "instapay", wallet: `${w.phone}@instapay`, full_name: "Limit Test User" },
    });
    if (r.status === 303 && /ok=1/.test(r.location || "")) {
      // Two days ago keeps the row inside the seven-day window while the unique day value keeps it
      // out of the one-per-day rule: the next attempt then meets the weekly ceiling, which is what
      // this check is about.
      const newest = h.one("SELECT id FROM withdrawals WHERE user_id=? ORDER BY id DESC LIMIT 1", w.id);
      const withinWeek = new Date(Date.now() - 2 * 86400_000).toISOString();
      h.db.raw.prepare("UPDATE withdrawals SET created_at=?, day=? WHERE id=?").run(withinWeek, `2025-11-0${i + 1}`, newest.id);
    } else {
      weeklyRefusal = decodeURIComponent(r.location || "");
    }
  }
  check("the weekly count ceiling refuses the request after the limit",
    !!weeklyRefusal && /7|٧/.test(weeklyRefusal), weeklyRefusal || "no refusal");

  h.close();
}

// ------------------------------------------------------------------ 5. known networks
{
  section("known networks: measured, off by default, and one switch");
  const dcCf = { asn: 16509, asOrganization: "Amazon", country: "EG" };
  const egCf = { asn: 36935, asOrganization: "Vodafone Egypt", country: "EG" };

  const off = makeEnv({ TR_MAX_POINTS: "100000", TR_DAILY_POINTS_CAP: "500000" });
  const a = await newUser(off, "net", { cf: dcCf });
  const wall = await off.call("/offers/wall", { jar: a.jar, cf: dcCf });
  const tx = (wall.text.match(/transaction_id=([A-Za-z0-9-]+)/) || [])[1];
  check("the wall records the network the person is on", !!tx && !!off.one("SELECT net_class FROM tr_sessions WHERE transaction_id=?", tx),
    `tx=${tx}`);
  const session = off.one("SELECT net_class, asn FROM tr_sessions WHERE transaction_id=?", tx);
  check("a hosting ASN is classified as datacenter", session && session.net_class === "datacenter", JSON.stringify(session));
  const okCredit = await off.call(postback(off.env, { transaction_id: tx, reward: 50, partner_id: "26329" }, off.env.TR_SECRET_KEY).replace(BASE, ""));
  check("with the block off, that completion still credits", okCredit.json && okCredit.json.status === "credited", JSON.stringify(okCredit.json));
  off.close();

  const on = makeEnv({ TR_MAX_POINTS: "100000", TR_DAILY_POINTS_CAP: "500000", NETWORK_BLOCK: "1" });
  const b = await newUser(on, "net2", { cf: dcCf });
  const wall2 = await on.call("/offers/wall", { jar: b.jar, cf: dcCf });
  const tx2 = (wall2.text.match(/transaction_id=([A-Za-z0-9-]+)/) || [])[1];
  const blocked = await on.call(postback(on.env, { transaction_id: tx2, reward: 50, partner_id: "26329" }, on.env.TR_SECRET_KEY).replace(BASE, ""));
  check("with the block on, the same completion is refused", blocked.json && blocked.json.status === "network_blocked", JSON.stringify(blocked.json));
  check("and it is parked with its network class",
    !!on.one("SELECT id FROM tr_orphans WHERE reason='network_blocked' ORDER BY id DESC LIMIT 1"));

  const c = await newUser(on, "net3", { cf: egCf });
  const wall3 = await on.call("/offers/wall", { jar: c.jar, cf: egCf });
  const tx3 = (wall3.text.match(/transaction_id=([A-Za-z0-9-]+)/) || [])[1];
  const egCredit = await on.call(postback(on.env, { transaction_id: tx3, reward: 50, partner_id: "26329" }, on.env.TR_SECRET_KEY).replace(BASE, ""));
  check("an Egyptian mobile line still credits with the block on", egCredit.json && egCredit.json.status === "credited", JSON.stringify(egCredit.json));

  const health = await on.call("/api/health");
  check("health reports how many sessions the block would have caught",
    !!health.json.network && typeof health.json.network.wouldBlock === "number", JSON.stringify(health.json.network));
  on.close();
}

// ------------------------------------------------------------------ 8. outside-in
// Written from outside the code: each check asks what the rule PROMISES, not what it implements.
{
  section("outside-in: the page, the record, and the second way in");
  const h = makeEnv({ TR_MAX_POINTS: "100000", TR_DAILY_POINTS_CAP: "500000" });

  // A brand-new account opening the withdraw page: the page states the rule before it can refuse.
  const fresh = await newUser(h, "fresh");
  const freshPage = await h.call("/withdraw", { jar: fresh.jar });
  check("a user with no payouts can open the withdraw page", freshPage.status === 200, `status ${freshPage.status}`);
  check("and the page names the number the first payout must go to",
    freshPage.text.includes(fresh.phone), "account number missing from the page");

  // A refused attempt leaves evidence an operator can find.
  const a = await newUser(h, "wal2");
  await credit(h, a.id, 25000);
  const away = await h.call("/api/withdraw", {
    method: "POST", jar: a.jar,
    form: { amount: "50", method: "instapay", wallet: `x-${uniq()}@instapay`, full_name: "Outside In" },
  });
  const refusedEvent = h.one("SELECT meta FROM events WHERE user_id=? AND name='withdraw_refused' ORDER BY id DESC LIMIT 1", a.id);
  check("the refused attempt is recorded", !!refusedEvent, "no event row");
  check("with the reason and the method",
    !!refusedEvent && /first_wallet_mismatch/.test(refusedEvent.meta || ""), refusedEvent && refusedEvent.meta);

  // A refusal must not poison the session: the right wallet still works straight after.
  const home = await h.call("/api/withdraw", {
    method: "POST", jar: a.jar,
    form: { amount: "50", method: "instapay", wallet: `${a.phone}@instapay`, full_name: "Outside In" },
  });
  check("the correct wallet still works after a refusal", home.status === 303 && /ok=1/.test(home.location || ""), `${home.status} ${home.location}`);

  // An InstaPay address carrying somebody else's number is another wallet, whatever it looks like.
  const b = await newUser(h, "wal3");
  await credit(h, b.id, 25000);
  const borrowed = await h.call("/api/withdraw", {
    method: "POST", jar: b.jar,
    form: { amount: "50", method: "instapay", wallet: `0109${rnd(7)}@instapay`, full_name: "Outside In" },
  });
  check("an address carrying another number is refused",
    borrowed.status === 303 && /err=/.test(borrowed.location || ""), `${borrowed.status} ${decodeURIComponent(borrowed.location || "")}`);
  check("and nothing was recorded for it", h.one("SELECT COUNT(*) AS c FROM withdrawals WHERE user_id=?", b.id).c === 0);

  // The rule is about the first payout PAID, not the first request made. A request that only sits
  // in review, or one that fails later, must not switch the rule off.
  const c = await newUser(h, "wal4");
  await credit(h, c.id, 25000);
  const first = await h.call("/api/withdraw", {
    method: "POST", jar: c.jar,
    form: { amount: "50", method: "instapay", wallet: `${c.phone}@instapay`, full_name: "Outside In" },
  });
  check("the first request is accepted into review", first.status === 303 && /ok=1/.test(first.location || ""), `${first.status}`);
  const cRow = h.one("SELECT * FROM withdrawals WHERE user_id=? ORDER BY id DESC LIMIT 1", c.id);
  check("and it is not paid yet", !!cRow && cRow.status !== "paid", cRow && cRow.status);
  // Let the once-a-day rule expire without paying anything.
  h.db.raw.prepare("UPDATE withdrawals SET created_at=?, day=? WHERE id=?")
    .run(new Date(Date.now() - 3 * 86400_000).toISOString(), "2026-01-05", cRow.id);
  // 100 is the minimum once a request exists, so a refusal here can only be the wallet rule.
  const afterUnpaid = await h.call("/api/withdraw", {
    method: "POST", jar: c.jar,
    form: { amount: "100", method: "instapay", wallet: `elsewhere-${uniq()}@instapay`, full_name: "Outside In" },
  });
  check("a different wallet is still refused while the first payout is unpaid",
    afterUnpaid.status === 303 && /err=/.test(afterUnpaid.location || ""),
    `${afterUnpaid.status} ${decodeURIComponent(afterUnpaid.location || "")}`);
  check("so the account still has exactly one request", h.one("SELECT COUNT(*) AS c FROM withdrawals WHERE user_id=?", c.id).c === 1,
    `rows ${h.one("SELECT COUNT(*) AS c FROM withdrawals WHERE user_id=?", c.id).c}`);

  // A first request that fails must not open the door either.
  const d = await newUser(h, "wal5");
  await credit(h, d.id, 25000);
  await h.call("/api/withdraw", {
    method: "POST", jar: d.jar,
    form: { amount: "50", method: "instapay", wallet: `${d.phone}@instapay`, full_name: "Outside In" },
  });
  const dRow = h.one("SELECT * FROM withdrawals WHERE user_id=? ORDER BY id DESC LIMIT 1", d.id);
  await h.call("/admin", {
    method: "POST", headers: { "x-admin-token": h.env.ADMIN_TOKEN },
    form: { action: "fail", id: String(dRow.id), reason: "test" },
  });
  h.db.raw.prepare("UPDATE withdrawals SET created_at=?, day=? WHERE id=?")
    .run(new Date(Date.now() - 3 * 86400_000).toISOString(), "2026-01-05", dRow.id);
  const afterFail = await h.call("/api/withdraw", {
    method: "POST", jar: d.jar,
    form: { amount: "100", method: "instapay", wallet: `other-${uniq()}@instapay`, full_name: "Outside In" },
  });
  check("a first request that failed does not unlock another wallet",
    afterFail.status === 303 && /err=/.test(afterFail.location || ""),
    `${afterFail.status} ${decodeURIComponent(afterFail.location || "")}`);

  // Over-blocking is the silent failure on the other side: different inboxes must stay different.
  const h2 = makeEnv({ TR_MAX_POINTS: "100000", TR_DAILY_POINTS_CAP: "500000" });
  const base = `over-${uniq()}`;
  const mk = async (email) => {
    const r = await h2.call("/api/signup", { method: "POST", form: { email, phone: "010" + rnd(8), "cf-turnstile-response": "" } });
    return (r.text.match(/(?:وضع التطوير|Dev mode)[\s\S]{0,200}?(\d{6})/) || [])[1];
  };
  const c1 = await mk(`${base}@gmail.com`);
  const c2 = await mk(`${base}x@gmail.com`);     // one extra character: a different inbox
  const c3 = await mk(`a.b.${base}@yahoo.com`);  // dots outside Gmail are part of the address
  const c4 = await mk(`ab${base}@yahoo.com`);    // and are not the same address as the dotted form
  check("an address one character longer is a different account", !!c1 && !!c2, `dev codes ${!!c1}/${!!c2}`);
  check("dots outside Gmail are not the same inbox", !!c3 && !!c4, `dev codes ${!!c3}/${!!c4}`);
  check("so four distinct inboxes made four accounts",
    h2.one("SELECT COUNT(*) AS c FROM users").c === 4, `users ${h2.one("SELECT COUNT(*) AS c FROM users").c}`);

  const upper = await mk(`  ${base.toUpperCase()}@GMAIL.COM  `);
  check("uppercase and surrounding spaces reach the same account", !upper, `dev code returned: ${!!upper}`);
  check("and no fifth account appeared",
    h2.one("SELECT COUNT(*) AS c FROM users").c === 4, `users ${h2.one("SELECT COUNT(*) AS c FROM users").c}`);
  h2.close();
  h.close();
}

// ---------------------------------------------------------------- the games
// A game with no English inside it is not "untranslated": it is broken for an English player, who
// taps an English card and lands in an Arabic screen. So the two things are kept in step here:
// a game may be offered to an English reader only if its file carries the localisation block.
section("games speak both languages");
{
  const strip = (html) => html.replace(/<script id="mk-l10n">[\s\S]*?<\/script>/, "")
    .replace(/<!--[\s\S]*?-->/g, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  for (const [slug, cfg] of Object.entries(GAMES)) {
    const file = new URL(`../game/${slug}.html`, import.meta.url);
    let html = "";
    try { html = readFileSync(file, "utf8"); } catch (e) { html = ""; }
    const exists = !!html;
    // a game that is not ready yet is a card that says "soon": it needs no file until it ships
    if (cfg.ready) check(`the file for ${slug} exists`, exists, `game/${slug}.html`);
    if (!exists) continue;
    const hasL10n = /<script id="mk-l10n">/.test(html);
    check(`"${slug}" is offered in English only if the game speaks English`, hasL10n === !!cfg.en,
      `file has the block: ${hasL10n}, registry says en: ${!!cfg.en}`);
    if (!hasL10n) continue;
    const leftover = strip(html).match(/[\u0600-\u06FF]/g) || [];
    check(`"${slug}" keeps every Arabic word inside the dictionary`, leftover.length === 0,
      `${leftover.length} Arabic character(s) outside the block`);
  }
}

// ---------------------------------------------------------------- the words
// Every fix in this batch is a sentence or a column that can quietly drift back. Each one gets a
// check that fails if it does.
section("the words cannot drift back");
{
  const howMuch = readFileSync(new URL("../site/guides/how-much/index.html", import.meta.url), "utf8");
  const rows = (howMuch.match(/<tbody data-mk-table="day-by-day">([\s\S]*?)<\/tbody>/) || [, ""])[1];
  check("the day-by-day cells carry numbers only, the unit lives in the caption",
    rows.length > 0 && !/جنيه/.test(rows), `${(rows.match(/جنيه/g) || []).length} unit(s) still in the cells`);
  check("and the table says which currency it is in", /<caption[^>]*>[^<]*جنيه/.test(howMuch));

  const en = readFileSync(new URL("../site/en/index.html", import.meta.url), "utf8");
  check("the english site pays the referral at the payout, not at the survey",
    !/after their first survey/i.test(en) && /first payout/i.test(en));

  const worker = readFileSync(new URL("../_worker.js", import.meta.url), "utf8");
  check("the ad promise is scoped to the app, where it is true",
    /مفيش إعلانات في التطبيق/.test(worker) && /No ads in the app/.test(worker));
}

// --------------------------------------------------- 12. the app is measured, the admin is not
{
  section("analytics: every app screen carries the beacon, the admin panel does not");
  const h = makeEnv();
  const u = await newUser(h, "bc");
  const app = await h.call("/app", { jar: u.jar });
  const beacon = (t) => (t.match(/cloudflareinsights/g) || []).length;
  check("/app carries the Cloudflare beacon once", beacon(app.text) === 1, `count ${beacon(app.text)}`);
  // A visitor with no session lands on the app's own home; a signed-in one is redirected (303, no
  // body), so the check has to be the anonymous request a new person actually makes.
  const home = await h.call("/");
  check("the app home carries it for a visitor with no session",
    home.status === 200 && beacon(home.text) === 1, `status ${home.status} count ${beacon(home.text)}`);
  const admin = await h.call("/admin", { headers: { "x-admin-token": h.env.ADMIN_TOKEN } });
  check("the admin panel renders without it", admin.status === 200 && beacon(admin.text) === 0,
    `status ${admin.status} count ${beacon(admin.text)}`);
  h.close();
}

// ---------------------- 13. the stale-hold sweep runs once an hour, not once per page load
{
  section("release sweep: once an hour, not on every page load, and it still releases");
  const h = makeEnv({ TR_MAX_POINTS: "100000", TR_DAILY_POINTS_CAP: "500000" });
  const u = await newUser(h, "rel");
  await credit(h, u.id, 5200);
  await h.call("/api/withdraw", {
    method: "POST", jar: u.jar,
    form: { amount: "50", method: "instapay", wallet: `${u.phone}@instapay`, full_name: "Release Test" },
  });
  const row = h.one("SELECT * FROM withdrawals ORDER BY id DESC LIMIT 1");
  check("the payout is waiting for review", row && row.status === "review", row && row.status);
  const admin = (form) => h.call("/admin", form
    ? { method: "POST", headers: { "x-admin-token": h.env.ADMIN_TOKEN }, form }
    : { headers: { "x-admin-token": h.env.ADMIN_TOKEN } });
  await admin({ action: "approve", id: String(row.id) });
  check("and it is approved", h.one("SELECT status FROM withdrawals WHERE id=?", row.id).status === "approved");

  const markerValue = () => (h.one("SELECT value FROM meta WHERE key='last_release_run'") || {}).value;
  const setMarker = (ms) => h.db.raw.prepare(
    "INSERT INTO meta(key,value) VALUES('last_release_run',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(ms));
  const ageRow = (id) => h.db.raw.prepare("UPDATE withdrawals SET reviewed_at=? WHERE id=?").run(new Date(Date.now() - 8 * 86400_000).toISOString(), id);
  const releasedRows = (id) => h.one("SELECT COUNT(*) AS c FROM withdrawal_reviews WHERE withdrawal_id=? AND action='released'", id).c;
  const status = (id) => h.one("SELECT status FROM withdrawals WHERE id=?", id).status;

  // An approval nobody paid, older than the release window: exactly what the sweep exists for.
  ageRow(row.id);
  const before = markerValue();
  const panel = await admin();
  check("the admin panel still loads inside the hour", panel.status === 200, `status ${panel.status}`);
  check("and that page load releases nothing", status(row.id) === "approved", "the sweep ran inside the hour");
  check("it writes nothing either: the marker is untouched", markerValue() === before, `${before} -> ${markerValue()}`);

  // Past the hour, the same page load is allowed to sweep.
  setMarker(Date.now() - 2 * 3600_000);
  await admin();
  const after = h.one("SELECT status, fail_reason FROM withdrawals WHERE id=?", row.id);
  check("an hour later the stale hold is released", after.status === "failed", after.status);
  check("the release says why, in the user's language", /اتفك الحجز/.test(after.fail_reason || ""), after.fail_reason);
  check("the decision is written down as a system action", releasedRows(row.id) === 1, `reviews ${releasedRows(row.id)}`);
  check("the run is recorded", h.one("SELECT COUNT(*) AS c FROM events WHERE name='withdraw_release_sweep'").c === 1);

  // A second stale hold that appears after that run waits for the next hour, not this one.
  h.db.raw.prepare("UPDATE withdrawals SET status='approved', decided_at=NULL, fail_reason=NULL WHERE id=?").run(row.id);
  ageRow(row.id);
  const beforeThird = markerValue();
  await admin();
  check("a second stale hold inside the same hour is left alone", status(row.id) === "approved");
  check("and that page load wrote nothing either", markerValue() === beforeThird, `${beforeThird} -> ${markerValue()}`);

  // The other call site is the withdrawal request itself, and it honours the same gate.
  setMarker(Date.now() - 2 * 3600_000);
  await h.call("/api/withdraw", {
    method: "POST", jar: u.jar,
    form: { amount: "50", method: "instapay", wallet: `${u.phone}@instapay`, full_name: "Release Test" },
  });
  check("a withdrawal request past the hour sweeps before it counts the balance", status(row.id) === "failed", status(row.id));
  h.close();
}

// --------------- 14. one bad row in the release sweep must not swallow the rest, or hide a release
{
  section("release sweep: a row that throws is recorded, the others still go through");
  const h = makeEnv({ TR_MAX_POINTS: "100000", TR_DAILY_POINTS_CAP: "500000" });
  const rows = [];
  for (const tag of ["r1", "r2", "r3"]) {
    const u = await newUser(h, tag);
    await credit(h, u.id, 5200);
    await h.call("/api/withdraw", {
      method: "POST", jar: u.jar,
      form: { amount: "50", method: "instapay", wallet: `${u.phone}@instapay`, full_name: "Row " + tag },
    });
    const row = h.one("SELECT * FROM withdrawals ORDER BY id DESC LIMIT 1");
    await h.call("/admin", { method: "POST", headers: { "x-admin-token": h.env.ADMIN_TOKEN }, form: { action: "approve", id: String(row.id) } });
    h.db.raw.prepare("UPDATE withdrawals SET reviewed_at=? WHERE id=?").run(new Date(Date.now() - 8 * 86400_000).toISOString(), row.id);
    rows.push(row);
  }
  check("three approvals are sitting stale", h.one("SELECT COUNT(*) AS c FROM withdrawals WHERE status='approved'").c === 3);

  // The second review insert throws. The first and third must still be released, and the one that
  // threw must not disappear: the UPDATE before it already lifted that hold.
  const realPrepare = h.env.DB.prepare.bind(h.env.DB);
  let inserts = 0;
  h.env.DB.prepare = (sql) => {
    const st = realPrepare(sql);
    if (!/INSERT INTO withdrawal_reviews/.test(sql)) return st;
    return {
      bind: (...a) => {
        const bound = st.bind(...a);
        return { run: async () => { inserts += 1; if (inserts === 2) throw new Error("injected: review insert failed"); return bound.run(); } };
      },
    };
  };
  h.db.raw.prepare("INSERT INTO meta(key,value) VALUES('last_release_run',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(Date.now() - 2 * 3600_000));
  const panel = await h.call("/admin", { headers: { "x-admin-token": h.env.ADMIN_TOKEN } });
  check("a failing row does not take the admin panel down", panel.status === 200, `status ${panel.status}`);
  const states = rows.map((r) => h.one("SELECT status FROM withdrawals WHERE id=?", r.id).status);
  check("every stale hold is released, including the row that threw", states.every((x) => x === "failed"), states.join(","));
  check("the row that threw did not fall back to approved", states[1] === "failed", states[1]);
  const skip = h.one("SELECT meta FROM events WHERE name='withdraw_release_row_failed'");
  const skipMeta = skip ? JSON.parse(skip.meta) : null;
  check("the skipped row is recorded with its id and the error",
    !!skipMeta && skipMeta.id === rows[1].id && /injected/.test(skipMeta.error || ""), skip && skip.meta);
  check("the record says the money was already released", !!skipMeta && skipMeta.status === "failed", skip && skip.meta);
  check("the other two were released and the user told", h.one("SELECT COUNT(*) AS c FROM events WHERE name='withdraw_released'").c === 2,
    `released events ${h.one("SELECT COUNT(*) AS c FROM events WHERE name='withdraw_released'").c}`);
  const sweepMeta = JSON.parse((h.one("SELECT meta FROM events WHERE name='withdraw_release_sweep' ORDER BY id DESC LIMIT 1") || {}).meta || "{}");
  check("the sweep records itself with both counts", sweepMeta.released === 2 && sweepMeta.failed === 1, JSON.stringify(sweepMeta));
  const markerNow = Number((h.one("SELECT value FROM meta WHERE key='last_release_run'") || {}).value || 0);
  check("and the marker moved, so the next hour does not retry the broken row", markerNow > Date.now() - 60_000, String(markerNow));
  h.env.DB.prepare = realPrepare;
  h.close();
}

console.log(`\n${checks - failures}/${checks} guard checks passed`);
if (failures) { console.log("\nFAILED: a guard does not hold. Do not deploy."); process.exit(1); }
console.log("\nOK: every guard refuses what it should, and says why.");
