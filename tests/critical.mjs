#!/usr/bin/env node
/**
 * MintKash critical-path tests.
 *
 * Plain Node 18+, no dependencies, no framework. Prints one PASS/FAIL line per check and exits
 * non-zero if anything fails, so `deploy.sh` can stop a production deploy on it.
 *
 * Runs against staging (its own database, its own secrets). What it needs from the target:
 *   signup open (the default; set SIGNUP_CLOSED=1 to close it), TURNSTILE_SECRET empty with
 *   TURNSTILE_ENFORCE=0, RESEND_API_KEY empty,
 *   DEV_SHOW_CODE=1, PAYOUTS_OPEN=1, SURVEY_WALL_OPEN=1, SIGNUP_IP_CAP high enough for a run.
 *
 * Environment:
 *   BASE            target origin, e.g. https://mintkash-staging.pages.dev
 *   TR_SECRET_KEY   the staging TheoremReach secret, to sign postbacks
 *   TR_PARTNER_ID   defaults to 26329
 *   EXPECT_COMMIT   if set, the deployed commit from /api/health must equal it
 */
import { createHmac } from "node:crypto";

const BASE = (process.env.BASE || "").replace(/\/+$/, "");
const TR_SECRET = process.env.TR_SECRET_KEY || "";
const PARTNER = process.env.TR_PARTNER_ID || "26329";
const EXPECT_COMMIT = process.env.EXPECT_COMMIT || "";
// A short SHA is how a person pins a commit; /api/health reports the full one. Compare prefixes so a
// correct deploy is not failed by the length of the string the runner happened to type.
const commitMatches = (live) => !!EXPECT_COMMIT && !!live && String(live).startsWith(EXPECT_COMMIT);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";

// Product numbers these checks depend on. Changing one of them is a product decision, not a test fix:
// change the number here on purpose, with the decision behind it, and expect the checks to follow.
const PIASTERS_PER_POINT = 3;         // 1000 points = 30 EGP
const REFERRAL_POINTS = 250;          // each side, once, after the invitee's first survey
const MIN_FIRST_WITHDRAW = 5000;      // 50 EGP on a user's first payout
const MIN_NEXT_WITHDRAW = 10000;      // 100 EGP after that
const MONTHLY_CAP_PIASTERS = 400000;  // 4,000 EGP in 30 days

if (!BASE) {
  console.error("BASE is required (e.g. BASE=https://mintkash-staging.pages.dev)");
  process.exit(2);
}
if (!TR_SECRET) {
  console.error("TR_SECRET_KEY is required: the staging TheoremReach secret, used to sign postbacks");
  process.exit(2);
}

// This suite creates accounts, credits points, requests payouts and reverses them. Against production
// it writes to real data, and a signed postback it sends is signed with whatever secret it was given -
// on 21 December a probe signed with the production secret landed in the production database. A test
// runner that can be pointed at production will eventually be pointed at production.
if (/^https:\/\/app\.mintkash\.com/i.test(BASE) && process.env.ALLOW_PROD_TESTS !== "1") {
  console.error("Refusing to run against production: " + BASE);
  console.error("These tests create accounts, credit points and move payouts. Use staging:");
  console.error("  BASE=https://mintkash-staging.pages.dev TR_SECRET_KEY=... ADMIN_TOKEN=... node tests/critical.mjs");
  console.error("If you really mean to run them against production, set ALLOW_PROD_TESTS=1.");
  process.exit(2);
}

let failures = 0;
let checks = 0;
let skipped = 0;
/** A check that cannot run here is not a failure: a red line nobody can act on teaches people to
 *  ignore red lines. It is announced, counted, and never turns the suite red. */
function skip(name, why = "") {
  skipped += 1;
  console.log(`SKIP  ${name}${why ? "  —  " + why : ""}`);
  return false;
}
function check(name, ok, detail = "") {
  checks += 1;
  if (ok) {
    console.log(`PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? "  —  " + detail : ""}`);
  }
  return ok;
}
/** When a signed request comes back bad_hash, the run is almost certainly signing with the wrong
 *  secret. Say that, instead of leaving the person to guess whether the endpoint is broken. */
function sigHint(r) {
  if (r && r.status === 403 && /bad_hash/.test(r.text || "")) {
    return "  [the worker rejected the signature: this run is signing with a secret the target does not have. Check STAGING_TR_SECRET_KEY against the project's TR_SECRET_KEY.]";
  }
  return "";
}

function section(title) {
  console.log(`\n-- ${title}`);
}

// ------------------------------------------------------------------ http
function cookieFrom(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get("set-cookie") || ""];
  const jar = {};
  for (const c of raw) {
    if (!c) continue;
    const [pair] = c.split(";");
    const i = pair.indexOf("=");
    if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
  return jar;
}
function cookieHeader(jar) {
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
}

async function req(method, path, { body, jar, headers = {}, form = false } = {}) {
  const url = BASE + path;
  const h = { ...headers };
  if (jar && Object.keys(jar).length) h.cookie = cookieHeader(jar);
  let payload;
  if (body != null) {
    if (form) {
      h["content-type"] = "application/x-www-form-urlencoded";
      payload = new URLSearchParams(body).toString();
    } else {
      h["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
  }
  const res = await fetch(url, { method, headers: h, body: payload, redirect: "manual" });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { res, text, json, status: res.status, location: res.headers.get("location"), jar: cookieFrom(res) };
}

function signed(url) {
  const sig = createHmac("sha1", TR_SECRET).update(url).digest("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return url + "&hash=" + sig;
}

function trUrl(path, params) {
  const u = new URL(BASE + path);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  return u.toString();
}

const rnd = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join("");
const uniq = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ accounts
async function signup(email, phone, refCode) {
  const jar = refCode ? { mk_ref: refCode } : {};
  const r = await req("POST", "/api/signup", {
    form: true,
    jar,
    body: { email, phone, "cf-turnstile-response": "" },
  });
  Object.assign(jar, r.jar);
  return { r, jar };
}

async function verify(email, jar, code) {
  const r = await req("POST", "/api/verify", { form: true, jar, body: { email, code, lang: "ar" } });
  Object.assign(jar, r.jar);
  return r;
}

/** Sign up, read the dev code off the page, verify, return {id, code, jar, refCode}. */
async function newUser(label, refCode) {
  const email = `${label}-${uniq()}@mintkash.test`;
  const phone = "010" + rnd(8);
  const up = await signup(email, phone, refCode);
  if (!up.r.res.status && !up.r.res) throw new Error("signup request failed");
  const hint = up.r.text.match(/(?:وضع التطوير|Dev mode)[\s\S]{0,140}?(\d{6})/);
  if (!hint) {
    throw new Error(`no dev code on the signup page (status ${up.r.status}); is DEV_SHOW_CODE=1 and RESEND_API_KEY empty on this target?`);
  }
  const v = await verify(email, up.jar, hint[1]);
  if (v.status !== 303) throw new Error(`verify returned ${v.status}, expected 303`);
  const me = await req("GET", "/api/v1/me", { jar: up.jar });
  if (me.status !== 200) throw new Error(`/api/v1/me returned ${me.status} after verify`);
  return { id: me.json.user.id, email, phone, jar: up.jar, refCode: me.json.refCode, code: hint[1] };
}

async function balance(u) {
  const r = await req("GET", "/api/v1/balance", { jar: u.jar });
  return r.json || {};
}

/** Mark a payout paid the way a human does in /admin: approve first, then pay with a reference.
 *  The two steps are separate on purpose - approving says a person looked, paying says money left -
 *  so a test that jumps straight to "paid" would be testing a path the panel does not offer. */
async function adminApprove(id, ref) {
  const a = await req("POST", "/admin", {
    form: true,
    headers: { "x-admin-token": ADMIN_TOKEN },
    body: { action: "approve", id: String(id) },
  });
  if (a.status !== 303) return a;
  return req("POST", "/admin", {
    form: true,
    headers: { "x-admin-token": ADMIN_TOKEN },
    body: { action: "pay", id: String(id), paid_ref: ref },
  });
}

async function creditViaPostback(userId, points) {
  const tx = "test-" + uniq();
  const url = signed(trUrl("/api/theoremreach/postback", {
    transaction_id: tx, reward: points, partner_id: PARTNER, user_id: userId,
  }));
  const r = await req("GET", url.replace(BASE, ""));
  return { tx, ...r };
}

// ------------------------------------------------------------------ run
async function main() {
  console.log(`MintKash critical path against ${BASE}`);
  console.log(`commit under test: ${EXPECT_COMMIT || "(not pinned)"}\n`);

  section("health");
  let h = await req("GET", "/api/health");
  // Cloudflare serves a fresh deployment from some edges before others, so a single read straight after
  // a deploy can still show the previous commit. Wait it out rather than failing a good deploy on a race.
  if (EXPECT_COMMIT && !commitMatches(h.json && h.json.commit)) {
    for (let i = 0; i < 6 && !commitMatches(h.json && h.json.commit); i++) {
      await sleep(3000);
      h = await req("GET", "/api/health");
    }
  }
  check("health returns 200", h.status === 200, `status ${h.status}`);
  check("health reports ok", !!(h.json && h.json.ok), JSON.stringify(h.json).slice(0, 200));
  check("health reports the database reachable", !!(h.json && h.json.db && h.json.db.ok), JSON.stringify(h.json && h.json.db));
  const TR_CAPS = (h.json && h.json.trCaps) || {};
  check("health reports the postback ceilings", Number(TR_CAPS.maxPoints) > 0 && Number(TR_CAPS.dailyPoints) > 0,
    JSON.stringify(TR_CAPS));
  if (EXPECT_COMMIT) {
    check("deployed commit matches the one being promoted", commitMatches(h.json && h.json.commit),
      `deployed ${h.json && h.json.commit} expected ${EXPECT_COMMIT}`);
  }

  section("signup and email code");
  const landing = await req("GET", "/signup");
  check("the signup page is open, not showing the testers-only banner",
    landing.status === 200 && !/open to testers only|للمختبرين بس/.test(landing.text), `status ${landing.status}`);
  const a = await newUser("a");
  check("signup + code + verify produce a session", !!a.id, `user ${a.id}`);
  const me = await req("GET", "/api/v1/me", { jar: a.jar });
  check("session reads the account back", me.json && me.json.user && me.json.user.email === a.email, JSON.stringify(me.json).slice(0, 160));
  check("account is marked verified", me.json && me.json.user && me.json.user.verified === true);
  check("account has an invite code", me.json && typeof me.json.refCode === "string" && me.json.refCode.length >= 4, me.json && me.json.refCode);

  const noSession = await req("GET", "/api/v1/me");
  check("no cookie is rejected with 401", noSession.status === 401, `status ${noSession.status}`);

  section("getting back in after a mistyped phone");
  // A real person who exists, typing their email and the wrong phone, must not hit a dead end.
  const c = await newUser("c");
  const phoneOnly = await req("POST", "/api/signup", {
    form: true, body: { email: `other-${uniq()}@mintkash.test`, phone: c.phone, "cf-turnstile-response": "" },
  });
  check("a known phone with a different email is not refused",
    phoneOnly.status === 200, `status ${phoneOnly.status}`);
  check("and it does not reveal the account's address",
    !phoneOnly.text.includes(c.email) && /\*\*\*@/.test(phoneOnly.text), "the page named the account's email");
  check("and it says where the code went, masked, with no form",
    /\*\*\*@/.test(phoneOnly.text) && !phoneOnly.text.includes('name="code"'),
    "the page either offered a form or did not name the masked address");

  const wrongDigit = c.phone.slice(0, -1) + (c.phone.slice(-1) === "9" ? "8" : "9");
  const emailKnown = await req("POST", "/api/signup", {
    form: true, body: { email: c.email, phone: wrongDigit, "cf-turnstile-response": "" },
  });
  check("a known email with a wrong phone is not refused either",
    emailKnown.status === 200 && emailKnown.text.includes('name="code"'), `status ${emailKnown.status}`);

  const d = await newUser("d");   // a second real account, so its phone belongs to someone else
  const conflict = await req("POST", "/api/signup", {
    form: true, body: { email: c.email, phone: d.phone, "cf-turnstile-response": "" },
  });
  check("an email and a phone that belong to two different accounts is still refused",
    conflict.status === 409, `status ${conflict.status}`);

  section("the games are reachable and listed");
  const play = await req("GET", "/play", { jar: a.jar });
  const gameLinks = [...new Set([...play.text.matchAll(/href="\/game\/([a-z0-9-]+)"/g)].map((m) => m[1]))];
  check("/play answers 200 with a session", play.status === 200, `status ${play.status}`);
  check("/play lists at least five games", gameLinks.length >= 5, `found ${gameLinks.length}: ${gameLinks.join(", ")}`);
  for (const slug of gameLinks.slice(0, 6)) {
    const g = await req("GET", "/game/" + slug, { jar: a.jar });
    check(`game /game/${slug} answers 200`, g.status === 200, `status ${g.status}`);
  }

  section("daily claim");
  const beforeDaily = await balance(a);
  const d1 = await req("POST", "/api/v1/daily/claim", { jar: a.jar });
  check("daily claim succeeds", d1.status === 200 && d1.json && d1.json.ok === true, JSON.stringify(d1.json));
  check("daily claim pays points", d1.json && d1.json.amount > 0, `amount ${d1.json && d1.json.amount}`);
  const d2 = await req("POST", "/api/v1/daily/claim", { jar: a.jar });
  check("a second claim the same day pays nothing", d2.json && d2.json.already === true, JSON.stringify(d2.json));
  const dayInfo = await req("GET", "/api/v1/daily", { jar: a.jar });
  const cairo = new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10);
  // Cairo is UTC+2 all year. The claim day must follow Cairo, or a user can claim twice in one
  // Cairo day by claiming either side of 02:00. Outside 00:00-02:00 Cairo the two dates agree, so
  // this assertion only bites in the window that matters; the code uses one shared Cairo day.
  check("the claim day is the Cairo day", dayInfo.json && dayInfo.json.day === cairo, `reported ${dayInfo.json && dayInfo.json.day}, Cairo is ${cairo}`);

  const afterDaily = await balance(a);
  const dailyPiasters = (d1.json && d1.json.amount) * PIASTERS_PER_POINT;
  check("balance moved by exactly the daily reward",
    afterDaily.available - beforeDaily.available === dailyPiasters,
    `${beforeDaily.available} -> ${afterDaily.available}, expected +${dailyPiasters}`);

  section("points credit from a TheoremReach postback");
  const wall = await req("GET", "/offers/wall", { jar: a.jar });
  const txMatch = wall.text.match(/transaction_id=([A-Za-z0-9-]+)/);
  check("wall page starts a transaction", !!txMatch, `status ${wall.status}`);
  if (!txMatch) throw new Error("cannot continue without a wall transaction id");
  const tx = txMatch[1];
  const balBefore = (await balance(a)).available;
  const url = signed(trUrl("/api/theoremreach/postback", { transaction_id: tx, reward: 100, partner_id: PARTNER }));
  const p1 = await req("GET", url.replace(BASE, ""));
  check("signed postback credits", p1.status === 200 && p1.json && p1.json.status === "credited", JSON.stringify(p1.json) + sigHint(p1));
  const balAfter = (await balance(a)).available;
  check("credit is worth 100 points at the published rate", balAfter - balBefore === 100 * PIASTERS_PER_POINT, `${balBefore} -> ${balAfter}`);

  const p2 = await req("GET", url.replace(BASE, ""));
  const balAfterReplay = (await balance(a)).available;
  check("a replayed postback credits nothing", p2.json && p2.json.status === "duplicate", JSON.stringify(p2.json));
  check("a replayed postback leaves the balance alone", balAfterReplay === balAfter, `${balAfter} -> ${balAfterReplay}`);

  const unsigned = trUrl("/api/theoremreach/postback", { transaction_id: "forged-" + uniq(), reward: 999, partner_id: PARTNER });
  const forged = await req("GET", unsigned.replace(BASE, ""));
  check("an unsigned postback is rejected", forged.status === 403, `status ${forged.status}`);

  section("a valid completion with no wall session");
  const orphanish = await creditViaPostback(a.id, 50);
  check("it still credits the user", orphanish.json && orphanish.json.status === "credited", JSON.stringify(orphanish.json) + sigHint(orphanish));
  check("and says it was credited without a session", orphanish.json && orphanish.json.unmatched === true, JSON.stringify(orphanish.json));

  section("the postback guards");
  // A test that funds an account by defeating its own ceiling is testing the ceiling, not the payout.
  // So the ceiling is proven here, on purpose, once.
  const balBeforeCap = (await balance(a)).available;
  const overCapPostback = await creditViaPostback(a.id, Number(TR_CAPS.maxPoints) + 1);
  check("a postback above the per-postback ceiling is parked, not credited",
    overCapPostback.json && overCapPostback.json.status === "over_cap", JSON.stringify(overCapPostback.json) + sigHint(overCapPostback));
  const balAfterCap = (await balance(a)).available;
  check("and it leaves the balance untouched", balAfterCap === balBeforeCap, `${balBeforeCap} -> ${balAfterCap}`);

  const capUser = await newUser("cap2");
  const perCall = Number(TR_CAPS.maxPoints);
  let dailyHit = null;
  for (let i = 0; i < 6 && !dailyHit; i++) {
    const r = await creditViaPostback(capUser.id, perCall);
    if (r.json && r.json.status === "over_daily_cap") dailyHit = { i, r };
  }
  check("a user over the daily ceiling is refused, and told which ceiling",
    !!dailyHit, dailyHit ? JSON.stringify(dailyHit.r.json) : `no over_daily_cap after 6 credits of ${perCall} points`);
  const capBal2 = await balance(capUser);
  check("the refused credit is not in the balance",
    !dailyHit || capBal2.available <= Number(TR_CAPS.dailyPoints) * PIASTERS_PER_POINT,
    `available ${capBal2.available}`);

  section("reversal");
  const balBeforeRev = (await balance(a)).available;
  const salt = "test-" + uniq();
  const revUrl = signed(trUrl("/api/theoremreach/events", { enc_salt: salt }));
  const rev = await req("POST", revUrl.replace(BASE, ""), {
    body: { data: { event_type: "reversal", user_id: a.id, reversed_transactions: [{ transaction_id: tx, amount_in_dollars: "0.03", amount_in_currency: "100" }] } },
  });
  check("reversal is accepted", rev.status === 200 && rev.json && rev.json.handled === "reversal", JSON.stringify(rev.json) + sigHint(rev));
  const balAfterRev = (await balance(a)).available;
  check("the reversed points come off the balance", balBeforeRev - balAfterRev === 100 * PIASTERS_PER_POINT, `${balBeforeRev} -> ${balAfterRev}`);
  const revAgain = await req("POST", revUrl.replace(BASE, ""), {
    body: { data: { event_type: "reversal", user_id: a.id, reversed_transactions: [{ transaction_id: tx }] } },
  });
  const balAfterRev2 = (await balance(a)).available;
  check("a resent event is ignored by enc_salt", revAgain.json && revAgain.json.duplicate === true, JSON.stringify(revAgain.json));
  check("and takes nothing more off the balance", balAfterRev2 === balAfterRev, `${balAfterRev} -> ${balAfterRev2}`);
  const forgedRev = await req("POST", trUrl("/api/theoremreach/events", { enc_salt: "x-" + uniq() }).replace(BASE, ""), {
    body: { data: { event_type: "reversal", user_id: a.id, reversed_transactions: [] } },
  });
  check("an unsigned event is rejected", forgedRev.status === 403, `status ${forgedRev.status}`);

  section("referral attribution");
  const b = await newUser("b", a.refCode);
  const bBefore = await balance(b);
  const bCredit = await creditViaPostback(b.id, 120);
  check("the invitee's first survey credits", bCredit.json && bCredit.json.status === "credited", JSON.stringify(bCredit.json));
  await sleep(300);
  const bAfter = await balance(b);
  const aAfterRef = await balance(a);
  // The bonus is earned on the first survey and paid on the invitee's first payout: until the invitee
  // has been paid, nobody has proved they are a person with a wallet.
  check("the invitee's first survey pays only the survey", bAfter.available - bBefore.available === 120 * PIASTERS_PER_POINT,
    `${bBefore.available} -> ${bAfter.available}`);
  check("the referral bonus is not paid yet", aAfterRef.available === balAfterRev2, `${balAfterRev2} -> ${aAfterRef.available}`);

  // Now the invitee takes a first payout, and the bonus becomes money on both sides.
  let bBal = await balance(b);
  let bGuard = 0;
  while (bBal.available < MIN_FIRST_WITHDRAW && bGuard < 6) {
    await creditViaPostback(b.id, 2000);
    bBal = await balance(b);
    bGuard += 1;
  }
  const bReq = await req("POST", "/api/withdraw", {
    form: true, jar: b.jar,
    body: { amount: String(MIN_FIRST_WITHDRAW / 100), method: "instapay", wallet: `${b.phone}@instapay`, full_name: "Referral Invitee" },
  });
  const bList = await req("GET", "/api/v1/withdrawals", { jar: b.jar });
  const bWid = bList.json && bList.json.requests && bList.json.requests[0] && bList.json.requests[0].id;
  check("the invitee's first payout is accepted", bReq.status === 303 && String(bReq.location).includes("ok=1") && !!bWid, `${bReq.status} ${bReq.location}`);
  if (ADMIN_TOKEN && bWid) {
    const aBeforeReferral = await balance(a);
    const bBeforePay = await balance(b);
    await adminApprove(bWid, "GATE-REF-" + uniq());
    const aAfterReferral = await balance(a);
    const bAfterPay = await balance(b);
    check("paying the invitee pays the inviter's referral bonus",
      aAfterReferral.available - aBeforeReferral.available === REFERRAL_POINTS * PIASTERS_PER_POINT,
      `${aBeforeReferral.available} -> ${aAfterReferral.available}`);
    check("and the invitee gets their side too",
      bAfterPay.total === bBeforePay.total - MIN_FIRST_WITHDRAW + REFERRAL_POINTS * PIASTERS_PER_POINT,
      `${bBeforePay.total} -> ${bAfterPay.total}`);
  } else {
    skip("the referral bonus pays on the invitee's first payout", "ADMIN_TOKEN is not set, so the invitee cannot be paid");
  }

  section("withdrawal validation");
  // one wallet address belongs to one account forever, so every run needs its own
  // The first payout must land on the number the account signed up with, so the test uses it too.
  const WALLET = `${a.phone}@instapay`;
  let bal = await balance(a);
  let guard = 0;
  // 150 EGP or more, not 50: after a 50 EGP payout the next minimum is 100 EGP, so a second request can
  // only reach the 24-hour rule if there is still 100 EGP available. At 52 EGP the second attempt is
  // refused by the minimum and the test would report the daily rule working when it was never read.
  while (bal.available < 15200 && guard < 10) {
    await creditViaPostback(a.id, 5200);
    bal = await balance(a);
    guard += 1;
  }
  check("balance is enough to test a payout and the daily rule", bal.available >= MIN_FIRST_WITHDRAW + MIN_NEXT_WITHDRAW + 200, `available ${bal.available}`);

  const belowMin = await req("POST", "/api/withdraw", {
    form: true, jar: a.jar,
    body: { amount: "10", method: "instapay", wallet: WALLET, full_name: "Test User Name" },
  });
  check("a request below the minimum is refused", belowMin.status === 303 && String(belowMin.location).includes("err="), String(belowMin.location));

  const overBalance = await req("POST", "/api/withdraw", {
    form: true, jar: a.jar,
    body: { amount: "99999", method: "instapay", wallet: WALLET, full_name: "Test User Name" },
  });
  check("a request above the balance is refused", overBalance.status === 303 && String(overBalance.location).includes("err="), String(overBalance.location));

  const badMethod = await req("POST", "/api/withdraw", {
    form: true, jar: a.jar,
    body: { amount: "50", method: "paypal", wallet: WALLET, full_name: "Test User Name" },
  });
  check("an unknown payout method is refused", badMethod.status === 303 && String(badMethod.location).includes("err="), String(badMethod.location));

  const badWallet = await req("POST", "/api/withdraw", {
    form: true, jar: a.jar,
    body: { amount: "50", method: "vodafone", wallet: "12345", full_name: "Test User Name" },
  });
  check("a malformed wallet number is refused", badWallet.status === 303 && String(badWallet.location).includes("err="), String(badWallet.location));

  const noName = await req("POST", "/api/withdraw", {
    form: true, jar: a.jar,
    body: { amount: "50", method: "instapay", wallet: WALLET, full_name: "ab" },
  });
  check("a missing full name is refused", noName.status === 303 && String(noName.location).includes("err="), String(noName.location));

  const good = await req("POST", "/api/withdraw", {
    form: true, jar: a.jar,
    body: { amount: "50", method: "instapay", wallet: WALLET, full_name: "Test User Name", show_proof: "1" },
  });
  check("a valid request is accepted", good.status === 303 && String(good.location).includes("ok=1"), `${good.status} ${good.location}`);

  const list = await req("GET", "/api/v1/withdrawals", { jar: a.jar });
  const rows = (list.json && list.json.requests) || [];
  // A first payout is always reviewed before any transfer. `requested` is the older name for the
  // same waiting state; either one means the money has not moved.
  check("the request is recorded and waiting for a human",
    rows.length === 1 && ["review", "requested"].includes(rows[0].status) && rows[0].amount === MIN_FIRST_WITHDRAW,
    JSON.stringify(rows));
  check("and it carries a reference the user can quote", /^MK-\d{6}$/.test(String(rows[0].public_ref || "")), rows[0].public_ref);
  check("the first payout is in the review queue", rows[0].status === "review" && /first_payout/.test(String(rows[0].review_reason || "")),
    `${rows[0].status} ${rows[0].review_reason}`);
  // A requested payout is money the user has already asked for: it must stop counting as spendable the
  // moment it is requested, not when a human marks it pending.
  const balAfterReq = await balance(a);
  check("an open request stops counting as spendable", balAfterReq.available === bal.available - MIN_FIRST_WITHDRAW,
    `available ${bal.available} -> ${balAfterReq.available}`);
  check("and it is what pending now holds", Number(balAfterReq.pending || 0) === MIN_FIRST_WITHDRAW, `pending ${balAfterReq.pending}`);
  check("the total balance did not move", balAfterReq.total === bal.total, `total ${bal.total} -> ${balAfterReq.total}`);

  // The reason matters as much as the refusal. Before a requested payout counted as open, the whole
  // balance still looked spendable, so this request slipped past the available check and was refused by
  // the daily rule instead: a refusal for the wrong reason, which is what a user would have seen too.
  const askEgP = Math.floor(Number(balAfterReq.available || 0) / 100) + 1;
  const aboveAvailable = await req("POST", "/api/withdraw", {
    form: true, jar: a.jar,
    body: { amount: String(askEgP), method: "instapay", wallet: `t-${uniq()}@instapay`, full_name: "Test User Name" },
  });
  const aboveMsg = decodeURIComponent(String(aboveAvailable.location || ""));
  check(`${askEgP} EGP is refused for being above what is still available`,
    aboveAvailable.status === 303 && /available|المتاح/.test(aboveMsg), aboveMsg || `status ${aboveAvailable.status}`);

  // The same wallet on purpose: this check is about the daily rule. A different wallet would also
  // trip the first-payout rule, and the refusal would name that rule instead of the one under test.
  const second = await req("POST", "/api/withdraw", {
    form: true, jar: a.jar,
    body: { amount: "100", method: "instapay", wallet: WALLET, full_name: "Test User Name" },
  });
  const secondMsg = decodeURIComponent(String(second.location || ""));
  check("a second request the same day is refused by the daily rule",
    second.status === 303 && /24 hours|24 ساعة/.test(secondMsg), secondMsg || `status ${second.status}`);

  // Paying a payout must take the money out of the balance, once. Without this the user is paid and
  // their available balance comes straight back, so the same money can be requested again tomorrow.
  if (!ADMIN_TOKEN) {
    skip("a paid payout debits the ledger",
      "ADMIN_TOKEN is not set, so the gate cannot mark a payout paid. Export STAGING_ADMIN_TOKEN.");
  } else {
    const payRef = "GATE-" + uniq();
    const ap = await adminApprove(rows[0].id, payRef);
    check("the payout can be marked paid", ap.status === 303, `status ${ap.status}`);
    const balPaid = await balance(a);
    check("paying a payout takes the money out of the total",
      balPaid.total === bal.total - MIN_FIRST_WITHDRAW, `total ${bal.total} -> ${balPaid.total}`);
    check("available does not come back after a payout",
      balPaid.available === bal.available - MIN_FIRST_WITHDRAW, `available ${bal.available} -> ${balPaid.available}`);
    check("and the payout is reported as paid", Number(balPaid.paid || 0) === MIN_FIRST_WITHDRAW, `paid ${balPaid.paid}`);
    const ap2 = await adminApprove(rows[0].id, payRef);
    const balPaid2 = await balance(a);
    check("a second click on the same payout does not debit twice",
      ap2.status === 303 && balPaid2.total === balPaid.total, `total ${balPaid.total} -> ${balPaid2.total}`);
  }

  section("two payout requests at the same moment");
  const par = await newUser("par");
  let parBal = await balance(par);
  let parGuard = 0;
  while (parBal.available < 12000 && parGuard < 6) {
    await creditViaPostback(par.id, 4000);
    parBal = await balance(par);
    parGuard += 1;
  }
  check("the racing account is funded", parBal.available >= 12000, `available ${parBal.available}`);
  const race = await Promise.all([
    req("POST", "/api/withdraw", { form: true, jar: par.jar, body: { amount: "50", method: "instapay", wallet: `${par.phone}@instapay`, full_name: "Race Test One" } }),
    req("POST", "/api/withdraw", { form: true, jar: par.jar, body: { amount: "50", method: "instapay", wallet: `${par.phone}2@instapay`, full_name: "Race Test Two" } }),
  ]);
  const okCount = race.filter((r) => r.status === 303 && String(r.location).includes("ok=1")).length;
  const parList = await req("GET", "/api/v1/withdrawals", { jar: par.jar });
  const parRows = (parList.json && parList.json.requests) || [];
  check("two simultaneous requests produce exactly one payout", okCount === 1 && parRows.length === 1,
    `ok=${okCount} rows=${parRows.length} statuses=${race.map((r) => r.status).join(",")}`);
  const loser = race.find((r) => !String(r.location || "").includes("ok=1"));
  const loserMsg = decodeURIComponent(String((loser && loser.location) || ""));
  check("and the other is answered with the rule, not a 500",
    !!loser && loser.status === 303 && /24 hours|24 ساعة/.test(loserMsg), `${loser && loser.status} ${loserMsg}`);

  section("the monthly payout cap");
  // The section needs one credit bigger than the monthly cap, which only an environment with a raised
  // postback ceiling allows. Staging has TR_MAX_POINTS at 250,000; production refuses anything above
  // 6,000 with over_cap, which is the guard working. Against production this section cannot run, and
  // saying so is the honest result - failing would blame the code for a test that cannot be built here.
  const capPoints = Math.ceil((MONTHLY_CAP_PIASTERS + 200000) / PIASTERS_PER_POINT);
  const ceiling = Number(TR_CAPS.maxPoints) || 0;
  if (ceiling && capPoints > ceiling) {
    console.log(`SKIP  the monthly cap cannot be tested here: it needs one ${capPoints}-point credit and ` +
      `this environment's postback ceiling is ${ceiling}. That ceiling is the guard doing its job. ` +
      `Run the suite against staging, whose ceiling is raised for exactly this.`);
  } else {
  const capU = await newUser("cap");
  const capCredit = await creditViaPostback(capU.id, capPoints);
  check("a balance above the cap can be credited", capCredit.json && capCredit.json.status === "credited",
    JSON.stringify(capCredit.json).slice(0, 140) + sigHint(capCredit));
  const capBal = await balance(capU);
  check("and it is above the cap", capBal.available > MONTHLY_CAP_PIASTERS, `available ${capBal.available}`);
  const overCap = await req("POST", "/api/withdraw", {
    form: true, jar: capU.jar,
    body: { amount: String(Math.floor(MONTHLY_CAP_PIASTERS / 100) + 1), method: "instapay", wallet: `${capU.phone}@instapay`, full_name: "Cap Test User" },
  });
  const capMsg = decodeURIComponent(String(overCap.location || ""));
  check("a request above the monthly cap is refused for that reason",
    overCap.status === 303 && /cap|سقف/.test(capMsg), capMsg || `status ${overCap.status}`);
  }

  section("a reversal after the money has gone out");
  const f = await newUser("f");
  const fCredit = await creditViaPostback(f.id, 3400);
  check("the account is funded", fCredit.json && fCredit.json.status === "credited", JSON.stringify(fCredit.json).slice(0, 140));
  const fReq = await req("POST", "/api/withdraw", {
    form: true, jar: f.jar,
    body: { amount: String(MIN_FIRST_WITHDRAW / 100), method: "instapay", wallet: `${f.phone}@instapay`, full_name: "Flag Test User" },
  });
  const fList = await req("GET", "/api/v1/withdrawals", { jar: f.jar });
  const fWid = fList.json && fList.json.requests && fList.json.requests[0] && fList.json.requests[0].id;
  check("its payout request is accepted", fReq.status === 303 && String(fReq.location).includes("ok=1") && !!fWid,
    `${fReq.status} ${fReq.location}`);
  if (!ADMIN_TOKEN || !fWid) {
    skip("a reversal after a payout is clamped at zero", "ADMIN_TOKEN is not set, so the payout cannot be paid");
  } else {
    await adminApprove(fWid, "GATE-" + uniq());
    const fAfterPay = await balance(f);
    check("after the payout the balance holds only what is left",
      fAfterPay.total === 3400 * PIASTERS_PER_POINT - MIN_FIRST_WITHDRAW, `total ${fAfterPay.total}`);
    const revUrlF = signed(trUrl("/api/theoremreach/events", { enc_salt: "flag-" + uniq() }));
    const revF = await req("POST", revUrlF.replace(BASE, ""), {
      body: { data: { event_type: "reversal", user_id: f.id, reversed_transactions: [{ transaction_id: fCredit.tx }] } },
    });
    // The events endpoint answers with one entry per reversed transaction.
    const revRow = (revF.json && revF.json.transactions && revF.json.transactions[0]) || {};
    check("a reversal of the survey that was already paid out is accepted",
      revF.json && revF.json.handled === "reversal" && revRow.status === "reversed", JSON.stringify(revF.json) + sigHint(revF));
    check("it claws only what is still there", revRow.clawed === fAfterPay.available,
      `clawed ${revRow.clawed}, had ${fAfterPay.available}`);
    check("and records the rest as a shortfall", revRow.shortfall === MIN_FIRST_WITHDRAW,
      `shortfall ${revRow.shortfall}`);
    const fZero = await balance(f);
    check("the balance stops at zero and never goes below", fZero.total === 0 && fZero.available === 0,
      `total ${fZero.total} available ${fZero.available}`);
    const fEarn = await creditViaPostback(f.id, 100);
    check("a flagged account still earns", fEarn.json && fEarn.json.status === "credited", JSON.stringify(fEarn.json).slice(0, 140));
    const fAsk = await req("POST", "/api/withdraw", {
      form: true, jar: f.jar,
      body: { amount: String(MIN_NEXT_WITHDRAW / 100), method: "instapay", wallet: `t-${uniq()}@instapay`, full_name: "Flag Test User" },
    });
    const fMsg = decodeURIComponent(String(fAsk.location || ""));
    check("and it is refused for an ordinary money reason, not for being flagged",
      fAsk.status === 303 && /available|المتاح|24 hours|24 ساعة|minimum|الحد الأدنى/.test(fMsg) && !/موقوف|suspended/.test(fMsg), fMsg);
  }

  section("ban event");
  const bAfterPayBal = (await balance(b)).available;
  const banUrl = signed(trUrl("/api/theoremreach/events", { enc_salt: "ban-" + uniq() }));
  const ban = await req("POST", banUrl.replace(BASE, ""), { body: { data: { event_type: "ban", user_id: b.id, ban_reason: "test" } } });
  check("ban is accepted", ban.status === 200 && ban.json && ban.json.handled === "ban", JSON.stringify(ban.json) + sigHint(ban));
  const bannedCredit = await creditViaPostback(b.id, 500);
  check("a banned account is not credited", bannedCredit.json && bannedCredit.json.status !== "credited", JSON.stringify(bannedCredit.json));
  const bFinal = await balance(b);
  check("and its balance did not move", bFinal.available === bAfterPayBal, `${bAfterPayBal} -> ${bFinal.available}`);
  const bannedWithdraw = await req("POST", "/api/withdraw", {
    form: true, jar: b.jar,
    body: { amount: "50", method: "instapay", wallet: `t-${uniq()}@instapay`, full_name: "Banned User" },
  });
  check("a banned account cannot request a payout", bannedWithdraw.status === 303 && String(bannedWithdraw.location).includes("err="), String(bannedWithdraw.location));


  section("a notification is written once and read in the reader's language");
  // A notification is stored by whichever event caused it and read later, possibly in the other
  // language. The English twin lives in the same column as {"ar":..,"en":..} ONLY when a caller
  // supplies it; a caller that supplies nothing must store the plain string it always stored, or
  // every reader of that column (the API, the admin view, the push sender) starts seeing JSON.
  const noteUser = await newUser("n");
  const daily = await req("POST", "/api/daily", { jar: noteUser.jar, form: true, body: {} });
  check("the daily claim is accepted", daily.status === 303, `status ${daily.status}`);
  const notes = await req("GET", "/api/v1/notifications", { jar: noteUser.jar });
  const noteList = (notes.json && notes.json.notifications) || [];
  check("the daily claim wrote a notification", noteList.length >= 1, `${noteList.length}`);
  const first = noteList[0] || {};
  check("its title is a plain string, not a wrapper", typeof first.title === "string" && first.title.charAt(0) !== "{", String(first.title).slice(0, 60));
  check("and it is the Arabic sentence the caller passed", /[\u0600-\u06FF]/.test(String(first.title)), String(first.title).slice(0, 60));
  const enNotes = await req("GET", "/api/v1/notifications?lang=en", { jar: noteUser.jar });
  const enFirst = ((enNotes.json && enNotes.json.notifications) || [])[0] || {};
  check("the same notification reads in English when asked in English", /[A-Za-z]{4,}/.test(String(enFirst.title)) && !/[\u0600-\u06FF]/.test(String(enFirst.title)), String(enFirst.title).slice(0, 60));
  const arNotes = await req("GET", "/api/v1/notifications?lang=ar", { jar: noteUser.jar });
  const arFirst = ((arNotes.json && arNotes.json.notifications) || [])[0] || {};
  check("and in Arabic when asked in Arabic", /[\u0600-\u06FF]/.test(String(arFirst.title)), String(arFirst.title).slice(0, 60));
  const enPage = await req("GET", "/notifications?lang=en", { jar: noteUser.jar });
  check("the English notifications page renders without leaking the wrapper", enPage.status === 200 && !enPage.text.includes('{"ar"'), `status ${enPage.status}`);

  // ------------------------------------------------------------ one bar, two languages
  // The app is one app. If the two nav bars disagree, an English reader cannot reach a page an
  // Arabic reader can, and that is a broken product, not a translation detail.
  const navTabs = (html) => {
    const m = String(html).match(/<div class="navscroll">([\s\S]*?)<\/div>/);
    if (!m) return null;
    // a label may hold two spans (full word for wide screens, short twin for phones): read the text
    return [...m[1].matchAll(/<a class="[^"]*" href="([^"]+)">([\s\S]*?)<\/a>/g)]
      .map((x) => ({ href: x[1], label: x[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() }));
  };
  section("one navigation bar, two languages");
  const arNav = navTabs((await req("GET", "/app?lang=ar", { jar: a.jar })).text) || "";
  const enNav = navTabs((await req("GET", "/app?lang=en", { jar: a.jar })).text) || "";
  check("the nav bar renders", !!arNav && arNav.length > 0 && !!enNav && enNav.length > 0,
    `ar ${arNav ? arNav.length : "none"} / en ${enNav ? enNav.length : "none"}`);
  check("both languages show the same number of tabs", !!arNav && !!enNav && arNav.length === enNav.length,
    `ar ${arNav ? arNav.length : 0} vs en ${enNav ? enNav.length : 0}`);
  check("the same destinations in the same order",
    !!arNav && !!enNav && arNav.map((t) => t.href).join(",") === enNav.map((t) => t.href).join(","),
    `ar ${(arNav || []).map((t) => t.href).join(" ")} | en ${(enNav || []).map((t) => t.href).join(" ")}`);
  check("every tab carries a label in both languages",
    !!arNav && !!enNav && arNav.every((t) => t.label) && enNav.every((t) => t.label));
  check("no English tab falls back to the Arabic word", !!enNav && enNav.every((t) => !/[\u0600-\u06FF]/.test(t.label)),
    (enNav || []).filter((t) => /[\u0600-\u06FF]/.test(t.label)).map((t) => t.href).join(" "));
  check("five tabs, not seven", !!arNav && arNav.length === 5, `ar ${arNav ? arNav.length : 0}`);
  // The payout is not a tab any more, so the balance screen has to carry the way to it.
  const balPage = await req("GET", "/balance", { jar: a.jar });
  check("the balance screen carries the payout button", balPage.status === 200 && /href="\/withdraw"/.test(balPage.text),
    `status ${balPage.status}`);

  // Every new account starts at zero, so the first thing it sees must not be a button that promises
  // a payout it cannot make. Below the minimum the button has to say what is still missing.
  const fresh = await newUser("zero");
  const zeroBal = await req("GET", "/balance", { jar: fresh.jar });
  check("a new account is not offered a payout button it cannot use",
    zeroBal.status === 200 && !/href="\/withdraw"/.test(zeroBal.text), `status ${zeroBal.status}`);
  const zeroNeeds = /([\d,]{3,})\s*(?:نقطة|points)/.exec(zeroBal.text.replace(/<[^>]+>/g, " "));
  check("it says how many points are still missing", !!zeroNeeds && Number(String(zeroNeeds[1]).replace(/,/g, "")) > 0,
    zeroNeeds ? zeroNeeds[0] : "no missing-points line on the balance screen");

  console.log(`\n${checks - failures}/${checks} checks passed` + (skipped ? `, ${skipped} skipped (needs ADMIN_TOKEN)` : ""));
  if (failures) {
    console.log(`\nFAILED: ${failures} check(s). Do not deploy.`);
    process.exit(1);
  }
  console.log("\nOK: every critical path behaves.");
}

main().catch((err) => {
  console.error("\nTEST RUN ABORTED:", err && err.message ? err.message : err);
  process.exit(1);
});
