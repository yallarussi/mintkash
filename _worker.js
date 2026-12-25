/**
 * MintKash — Cloudflare Pages Function (single-file app)
 * Routes:
 *   GET  /                     → static landing page (assets)
 *   GET  /app                  → dashboard (requires session)
 *   POST /api/signup           → create account, send email code
 *   POST /api/verify           → verify code, start session
 *   POST /api/logout
 *   POST /api/withdraw         → withdrawal request (gated)
 *   POST /api/cpx/postback     → CPX server-to-server reward credit
 *   GET  /admin                → manual review panel (?token=)
 *   POST /admin                → approve / pay / fail a withdrawal (the panel posts to /admin;
 *                                there is no /admin/decide route, and this line used to say there was)
 *
 * Bindings: DB (D1), ASSETS
 * Vars:     PAYOUTS_CLOSED ("1" closes payouts; anything else or unset leaves them open),
 *           EMAIL_FROM, DEV_SHOW_CODE ("0"|"1")
 * Secrets:  SESSION_SECRET, RESEND_API_KEY, TURNSTILE_SECRET, ADMIN_TOKEN, CPX_SECURE_KEY
 */

// ---- money model (decided 20 Dec 2026): 1000 points = 30 EGP, so 1 point = 3 piasters.
// Every amount below is piasters, every user-facing amount is points; the conversion is exact.
//
// PIASTERS_PER_POINT is the only name for the rate in this file. Every path that turns points
// into money reads it through ptsToPiasters(); nothing else may define a rate.
//
// The conversion happens when points are CREDITED, not when money is withdrawn: the ledger,
// the balance and the withdrawal record are all in piasters. The withdrawal form takes an EGP
// amount and checks it against a piaster balance, so the rate never enters that path.
// What that means for a user: the first payout minimum is 5,000 piasters (50 EGP), which is
// 1,667 points, and every later payout minimum is 10,000 piasters (100 EGP), which is 3,334 points.
const PIASTERS_PER_POINT = 3;
// A payout is "open" from the moment the user asks until a human pays it or it fails.
// ONE definition, used for the pending amount, for available (total minus open) and for the
// monthly cap window. Do not write this list anywhere else in this file.
// 'review' and 'approved' are open: the money has been asked for and not paid yet. Leaving them out
// would make a payout that is waiting for a human look spendable again.
const OPEN_WITHDRAWAL_STATUSES = ["review", "requested", "pending", "approved"];
const OPEN_STATUS_SQL = OPEN_WITHDRAWAL_STATUSES.map((s) => `'${s}'`).join(",");
// Payouts are open unless someone closes them on purpose. The old PAYOUTS_OPEN flag is retired and
// ignored: signup is open to everyone, so a closed payout door would only catch people after they had
// already done the work. PAYOUTS_CLOSED=1 is the explicit act that shuts it.
const payoutsOpen = (env) => env.PAYOUTS_CLOSED !== "1";
// ---- limits: every number that decides whether something is allowed, in one object -------------
// One place, on purpose. A limit written in two places is a limit that disagrees with itself: the
// admin panel used to promise a 2,000 EGP monthly cap while the code enforced 4,000. Everything
// below is the default; limits(env) resolves the staging overrides in this same function, and
// /api/health reports the resolved numbers so a test can compare against what the code actually
// reads instead of against a number typed into the test.
const LIMITS = {
  signup: {
    // Shared phones are real in Egypt: a brother and a sister, or the household phone. The phone
    // number is unique and is what actually stops a second account; the device ceiling is a second
    // line, and the account that would be the third on one device is refused AND recorded so a human
    // sees it instead of it vanishing.
    deviceCap: 2,
    ipCapPerDay: 15,         // CGNAT puts many real people behind one address; 5 refused them at scale
    codePerAccountHour: 6,
    codePerIpHour: 12,
    // A login code goes to the address already on the account, so the network ceiling protects
    // nothing there that the per-account ceiling does not. But "nothing" is not "no number": one
    // address asking for codes on many accounts is noise that can turn into abuse, so the login path
    // keeps a ceiling of its own, sized so that no real person on a carrier CGNAT can reach it.
    codePerIpHourLogin: 60,
    codeCooldownSec: 60,
    verifyFailsPerHour: 10,
    verifyAttemptsPerCode: 5,
  },
  surveys: {
    maxPointsPerPostback: 6000,   // the largest single survey the product advertises (180 EGP)
    maxPointsPerDay: 20000,
    // Completions per account per rolling hour. A count, not a value: a person who genuinely
    // answers twelve surveys in an hour is unusual, and a person who answers thirteen is a person
    // to look at. A points ceiling here would refuse a real long survey and blame the user for it.
    maxPerHour: 12,
  },
  withdrawals: {
    perDay: 1,
    perWeek: 3,                   // any 7 days, whatever the amount
    maxWeekPiasters: 300000,      // 3,000 EGP in any 7 days
    monthlyCapPiasters: 400000,   // 4,000 EGP per rolling 30 days
    minFirstPiasters: 5000,       // 50 EGP on a user's first payout
    minNextPiasters: 10000,       // 100 EGP after that
    largePiasters: 20000,         // 200 EGP and up: always reviewed by a human
  },
  referral: {
    // Referrals from one network in a day. Each one looks fine alone; the pattern is the abuse. The
    // ceiling holds the bonus (no money moves for either side) and records it, rather than refusing
    // the signup: the account is real, the payment is what waits.
    perNetworkPerDay: 20,
  },
  review: {
    newAccountDays: 7,            // a payout from an account younger than this is reviewed
    newWallet: true,              // a wallet this account has never been paid on is reviewed
    flaggedAccount: true,         // an account marked 'flagged' is reviewed
  },
  network: {
    // Off by default. Blocking a completion because of the network it came from can close the door
    // on real people, so it is measured first and turned on by a decision, not by a default.
    block: false,
    blockClasses: ["datacenter", "vpn"],
  },
};

/** Resolve the limits for this environment. The only place env overrides are read. */
function limits(env = {}) {
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
  return {
    signup: {
      ...LIMITS.signup,
      deviceCap: num(env.SIGNUP_DEVICE_CAP, LIMITS.signup.deviceCap),
      ipCapPerDay: num(env.SIGNUP_IP_CAP, LIMITS.signup.ipCapPerDay),
      codePerAccountHour: num(env.CODE_PER_ACCOUNT_HOUR, LIMITS.signup.codePerAccountHour),
      codePerIpHour: num(env.CODE_PER_IP_HOUR, LIMITS.signup.codePerIpHour),
      codePerIpHourLogin: num(env.CODE_PER_IP_HOUR_LOGIN, LIMITS.signup.codePerIpHourLogin),
    },
    surveys: {
      ...LIMITS.surveys,
      maxPointsPerPostback: num(env.TR_MAX_POINTS, LIMITS.surveys.maxPointsPerPostback),
      maxPointsPerDay: num(env.TR_DAILY_POINTS_CAP, LIMITS.surveys.maxPointsPerDay),
      maxPerHour: num(env.TR_MAX_PER_HOUR, LIMITS.surveys.maxPerHour),
    },
    withdrawals: { ...LIMITS.withdrawals },
    referral: { ...LIMITS.referral },
    review: { ...LIMITS.review },
    network: { ...LIMITS.network, block: env.NETWORK_BLOCK === "1" },
  };
}

const MIN_FIRST_WITHDRAW = LIMITS.withdrawals.minFirstPiasters;  // 50 EGP on a user's first payout
const MIN_NEXT_WITHDRAW = LIMITS.withdrawals.minNextPiasters;    // 100 EGP after that
const WITHDRAWALS_PER_DAY = LIMITS.withdrawals.perDay;
const MONTHLY_CAP_PIASTERS = LIMITS.withdrawals.monthlyCapPiasters; // 4,000 EGP per rolling 30 days
const ACCOUNT_AGE_DAYS = 3;
const MIN_SURVEYS = 1;
const CODE_TTL_MIN = 15;
const SESSION_DAYS = 30;
const REFERRAL_POINTS = 250;             // each side, once, after the invitee's first survey
const REFERRAL_MONTHLY_CAP = 20;
const TZ_OFFSET_HOURS = 2;               // Egypt: no DST since 2015

// ---------------------------------------------------------------- utilities
const enc = new TextEncoder();

const b64url = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function sha256Hex(s) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}

// An address is an identity only if it is the same string every time. Gmail ignores dots and treats
// +tag as the same inbox, so basel+1@gmail.com and basel+2@gmail.com were two accounts for one person
// under the old rule: the "one account per person" guard could be walked around with a plus sign.
// Normalising is what makes an email address mean an inbox rather than a string.
function normalizeEmail(raw) {
  const e = String(raw || "").trim().toLowerCase();
  const at = e.lastIndexOf("@");
  if (at < 0) return e;
  let local = e.slice(0, at);
  let domain = e.slice(at + 1);
  const plus = local.indexOf("+");
  if (plus > 0) local = local.slice(0, plus);
  // googlemail.com and gmail.com are the same inbox, and Gmail ignores dots in the local part.
  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") local = local.replace(/\./g, "");
  return `${local}@${domain}`;
}

function langOf(request, url) {
  const q = url && url.searchParams.get("lang");
  if (q === "en" || q === "ar") return q;
  return cookieGet(request, "mk_lang") === "en" ? "en" : "ar";
}

function cookieGet(request, name) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

function cookieSet(name, value, maxAgeSec) {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

async function makeSession(env, userId) {
  const exp = Date.now() + SESSION_DAYS * 86400_000;
  const payload = `${userId}.${exp}`;
  return `${payload}.${await hmac(env.SESSION_SECRET, payload)}`;
}

async function readSession(env, request) {
  const raw = cookieGet(request, "mk_s");
  if (!raw) return null;
  const [uid, exp, sig] = raw.split(".");
  if (!uid || !exp || !sig) return null;
  if (Number(exp) < Date.now()) return null;
  const expect = await hmac(env.SESSION_SECRET, `${uid}.${exp}`);
  if (expect !== sig) return null;
  return Number(uid);
}

const nowIso = () => new Date().toISOString();
const egp = (piasters) => (piasters / 100).toFixed(2);
// one balance, two ways of saying it
const pts = (piasters) => Math.round(Number(piasters || 0) / PIASTERS_PER_POINT);
const ptsToPiasters = (points) => Math.round(Number(points || 0) * PIASTERS_PER_POINT);
const num = (n) => Number(n || 0).toLocaleString("en-US");
const L = (lang, ar, en) => (lang === "en" ? en : ar);
const dirOf = (lang) => (lang === "en" ? "ltr" : "rtl");
// Arabic counts need four forms: 1, 2, 3-10, 11+. English needs two. Never print "1 استبيانات".
function cnt(n, lang, ar, en) {
  const v = Number(n || 0);
  if (lang === "en") return `${num(v)} ${v === 1 ? en.one : en.many}`;
  if (v === 0) return `${num(0)} ${ar.zero}`;
  if (v === 1) return ar.one;
  if (v === 2) return ar.two;
  if (v >= 3 && v <= 10) return `${num(v)} ${ar.few}`;
  return `${num(v)} ${ar.many}`;
}
const FORMS = {
  survey: { ar: { zero: "استبيان", one: "استبيان واحد", two: "استبيانان", few: "استبيانات", many: "استبيانًا" }, en: { one: "survey", many: "surveys" } },
  point: { ar: { zero: "نقطة", one: "نقطة واحدة", two: "نقطتان", few: "نقاط", many: "نقطة" }, en: { one: "point", many: "points" } },
  friend: { ar: { zero: "صديق", one: "صديق واحد", two: "صديقان", few: "أصدقاء", many: "صديقًا" }, en: { one: "friend", many: "friends" } },
  day: { ar: { zero: "يوم", one: "يوم واحد", two: "يومان", few: "أيام", many: "يومًا" }, en: { one: "day", many: "days" } },
  payout: { ar: { zero: "سحبة", one: "سحبة واحدة", two: "سحبتان", few: "سحبات", many: "سحبة" }, en: { one: "payout", many: "payouts" } },
};

// "0 أيام متتالية", "يوم متتالي", "يومان متتاليان", "3 أيام متتالية", "11 يومًا متتاليًا"
function daysInRow(n, lang) {
  const v = Number(n || 0);
  if (lang === "en") return `${num(v)} ${v === 1 ? "day" : "days"} in a row`;
  if (v === 1) return "يوم متتالي";
  if (v === 2) return "يومان متتاليان";
  if (v >= 3 && v <= 10) return `${num(v)} أيام متتالية`;
  if (v === 0) return "0 أيام متتالية";
  return `${num(v)} يومًا متتاليًا`;
}

const both = (piasters, lang) => `${num(pts(piasters))} ${L(lang, "نقطة", "pts")} <span style="color:var(--muted);font-weight:600">(${egp(piasters)} ${L(lang, "جنيه", "EGP")})</span>`;

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

function html(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", ...headers },
  });
}

const AR_MONTHS = ["يناير","فبراير","مارس","أبريل","مايو","يونيو","يوليو","أغسطس","سبتمبر","أكتوبر","نوفمبر","ديسمبر"];
const EN_MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
function arDate(iso, lang = "ar") {
  const d = new Date(iso);
  const months = lang === "en" ? EN_MONTHS : AR_MONTHS;
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

// ---------------------------------------------------------------- schema
// المخطط بيتظبط مرة واحدة لكل isolate، مش ٢٢ استعلام في كل طلب.
// غيّر SCHEMA_VERSION لما تضيف مايغريشن جديد.
const SCHEMA_VERSION = 7;

async function ensureSchema(db) {
  // Once per isolate, and once per database version — not once per request. The in-memory flag on
  // its own was not enough: a cold isolate, a burst of them, or a schema step that threw halfway
  // all re-ran the whole thing. On 21 Dec that was 60-64 full schema passes in a single minute of
  // staging traffic: thousands of statements that could not change anything, paid for out of the
  // same daily row-read budget as real users.
  const failedRecently = globalThis.__mkSchemaFailedAt && Date.now() - globalThis.__mkSchemaFailedAt < 60_000;
  if (globalThis.__mkSchemaV === SCHEMA_VERSION && !failedRecently) return;
  // The durable marker is what a fresh isolate reads: one row instead of forty-eight statements.
  try {
    const row = await db.prepare("SELECT value FROM meta WHERE key='schema'").first();
    if (row && Number(row.value) === SCHEMA_VERSION) {
      globalThis.__mkSchemaV = SCHEMA_VERSION;
      globalThis.__mkSchemaFailedAt = 0;
      return;
    }
  } catch (_) { /* no meta table yet: first run on this database, fall through */ }
  const stmts = [
    "CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)",
    "CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, phone TEXT UNIQUE NOT NULL, email_verified INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, last_seen_at TEXT, signup_ip TEXT, device_hash TEXT, asn INTEGER, country TEXT)",
    "CREATE TABLE IF NOT EXISTS email_codes(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, code_hash TEXT NOT NULL, expires_at TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS ledger(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, delta INTEGER NOT NULL, kind TEXT NOT NULL, ref TEXT, created_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS ledger_user ON ledger(user_id)",
    "CREATE TABLE IF NOT EXISTS surveys(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, provider TEXT NOT NULL, provider_tx TEXT UNIQUE NOT NULL, amount INTEGER NOT NULL, created_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS surveys_user ON surveys(user_id)",
    "CREATE TABLE IF NOT EXISTS withdrawals(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, amount INTEGER NOT NULL, method TEXT NOT NULL, wallet TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', note TEXT, created_at TEXT NOT NULL, decided_at TEXT, paid_ref TEXT, review_reason TEXT, reviewed_at TEXT, reviewed_by TEXT, public_ref TEXT)",
    "CREATE TABLE IF NOT EXISTS withdrawal_reviews(id INTEGER PRIMARY KEY AUTOINCREMENT, withdrawal_id INTEGER NOT NULL, action TEXT NOT NULL, note TEXT, actor TEXT, created_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS withdrawal_reviews_wd ON withdrawal_reviews(withdrawal_id)",
    "CREATE INDEX IF NOT EXISTS withdrawals_status ON withdrawals(status)",
    "CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, name TEXT NOT NULL, meta TEXT, created_at TEXT NOT NULL)",
    // Health asks two questions of this table every time it runs: the newest postback, and a 24-hour
    // tally by name. Without an index both are full scans, and a watcher that polls health every
    // thirty minutes pays for them out of the same daily row-read budget as real users. The index
    // turns both into seeks.
    "CREATE INDEX IF NOT EXISTS events_name_created ON events(name, created_at)",
    // The sign-up and verify paths ask "how many events of this kind does THIS user have in the
    // last hour" on every attempt. events_name_created leads with name, so that question still read
    // every matching row in the window: on staging one call read 5,749 rows, and 97 attempts in a
    // minute turned into 557,643 rows read in sixty seconds — most of the account's daily budget.
    // Leading with user_id turns the same question into a seek on a handful of rows.

    // A paid payout writes exactly one ledger row. The index is what makes a double click in /admin
    // impossible to turn into a double debit, whatever the human types in the reference field.
    "CREATE UNIQUE INDEX IF NOT EXISTS ledger_withdraw_once ON ledger(ref) WHERE kind='withdraw'",
    "CREATE UNIQUE INDEX IF NOT EXISTS ledger_referral_once ON ledger(ref) WHERE kind='referral'",
    "CREATE TABLE IF NOT EXISTS daily_claims(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, claim_day TEXT NOT NULL, amount INTEGER NOT NULL, created_at TEXT NOT NULL, UNIQUE(user_id, claim_day))",
    "CREATE TABLE IF NOT EXISTS push_runs(day TEXT PRIMARY KEY, created_at TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS push_subs(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, endpoint TEXT UNIQUE NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS push_subs_user ON push_subs(user_id)",
    "CREATE TABLE IF NOT EXISTS notifications(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT, href TEXT, read_at TEXT, created_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS notifications_user ON notifications(user_id)",
    "CREATE TABLE IF NOT EXISTS offers(id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, minutes INTEGER NOT NULL DEFAULT 5, reward INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1, url TEXT, created_at TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS game_sessions(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, nonce TEXT UNIQUE NOT NULL, issued_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, score_ms INTEGER, reward INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS game_sessions_user ON game_sessions(user_id)",
    "CREATE TABLE IF NOT EXISTS tr_sessions(transaction_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at TEXT NOT NULL, credited_at TEXT, ip TEXT, asn INTEGER, country TEXT, net_class TEXT)",
    "CREATE INDEX IF NOT EXISTS tr_sessions_user ON tr_sessions(user_id)",
    "CREATE TABLE IF NOT EXISTS referrals(id INTEGER PRIMARY KEY AUTOINCREMENT, referrer_id INTEGER NOT NULL, referee_id INTEGER NOT NULL UNIQUE, created_at TEXT NOT NULL, credited_at TEXT, amount INTEGER NOT NULL DEFAULT 0)",
    "CREATE INDEX IF NOT EXISTS referrals_referrer ON referrals(referrer_id)",
    // reliability layer (docs/runbook.md): every TheoremReach event received, completions we could not
    // attribute to a wall session, and every reversal clawback applied.
    "CREATE TABLE IF NOT EXISTS tr_events(enc_salt TEXT PRIMARY KEY, kind TEXT, user_id INTEGER, payload TEXT, created_at TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS tr_orphans(id INTEGER PRIMARY KEY AUTOINCREMENT, transaction_id TEXT, reward INTEGER, partner_id TEXT, payload TEXT, reason TEXT, created_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS tr_orphans_tx ON tr_orphans(transaction_id)",
    "CREATE TABLE IF NOT EXISTS reversals(id INTEGER PRIMARY KEY AUTOINCREMENT, provider_tx TEXT UNIQUE, user_id INTEGER, amount INTEGER, clawed INTEGER, shortfall INTEGER, created_at TEXT NOT NULL)",
  ];
  try {
    await db.batch(stmts.map((q) => db.prepare(q)));
  } catch (e) {
    // A schema step that throws used to be retried by every request that followed, each one paying
    // for the whole batch again. Record the failure and let a minute pass: the database is not
    // going to heal inside the same second, and the request in hand still fails on its own query
    // with a message that names the real problem.
    console.error("schema step failed:", e && e.message);
    globalThis.__mkSchemaV = SCHEMA_VERSION;
    globalThis.__mkSchemaFailedAt = Date.now();
    return;
  }
  // lightweight migrations: add columns if the table predates them
  for (const sql of [
    "ALTER TABLE users ADD COLUMN referred_by INTEGER",
    "ALTER TABLE users ADD COLUMN ref_code TEXT",
    "ALTER TABLE email_codes ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE game_sessions ADD COLUMN game TEXT",
    "ALTER TABLE users ADD COLUMN points INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE withdrawals ADD COLUMN full_name TEXT",
    "ALTER TABLE withdrawals ADD COLUMN proofs_opt_in INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE withdrawals ADD COLUMN fail_reason TEXT",
    "ALTER TABLE withdrawals ADD COLUMN day TEXT",
    "ALTER TABLE tr_orphans ADD COLUMN reason TEXT",
    "ALTER TABLE withdrawals ADD COLUMN review_reason TEXT",
    "ALTER TABLE withdrawals ADD COLUMN reviewed_at TEXT",
    "ALTER TABLE withdrawals ADD COLUMN reviewed_by TEXT",
    "ALTER TABLE withdrawals ADD COLUMN public_ref TEXT",
    "ALTER TABLE tr_sessions ADD COLUMN ip TEXT",
    "ALTER TABLE tr_sessions ADD COLUMN asn INTEGER",
    "ALTER TABLE tr_sessions ADD COLUMN country TEXT",
    "ALTER TABLE tr_sessions ADD COLUMN net_class TEXT",
  ]) {
    try { await db.prepare(sql).run(); } catch (_) { /* already exists */ }
  }
  // Integrity guards, once, after the columns they use exist: a game round claimed twice, two
  // payouts on the same day, and two withdrawals sharing a public reference. They used to run
  // before the ALTERs above and fail on a fresh database, and the empty catch hid it — the rule
  // had no backstop behind its check-then-insert and nothing said so. Now they run in one place,
  // in order, and a failure is written down instead of swallowed.
  for (const sql of [
    // Read-path indexes for the queries the sign-up, verify and withdraw guards run on every
    // attempt. They live here, after the ALTERs above, because an index over a column that a
    // migration is about to add fails on an old database and takes the whole schema step with it.
    "CREATE INDEX IF NOT EXISTS events_user_name_created ON events(user_id, name, created_at)",
    "CREATE INDEX IF NOT EXISTS users_ref_code ON users(ref_code)",
    "CREATE INDEX IF NOT EXISTS users_device_hash ON users(device_hash)",
    "CREATE INDEX IF NOT EXISTS users_signup_ip ON users(signup_ip)",
    "CREATE INDEX IF NOT EXISTS email_codes_user_created ON email_codes(user_id, created_at)",
    "CREATE INDEX IF NOT EXISTS withdrawals_user_status ON withdrawals(user_id, status)",
    "CREATE UNIQUE INDEX IF NOT EXISTS ledger_game_once ON ledger(ref) WHERE kind='game'",
    "CREATE UNIQUE INDEX IF NOT EXISTS ledger_referral_once ON ledger(ref) WHERE kind='referral'",
    "CREATE UNIQUE INDEX IF NOT EXISTS withdrawals_one_per_day ON withdrawals(user_id, day) WHERE day IS NOT NULL",
    "CREATE UNIQUE INDEX IF NOT EXISTS withdrawals_public_ref ON withdrawals(public_ref) WHERE public_ref IS NOT NULL",
  ]) {
    try { await db.prepare(sql).run(); }
    catch (e) { console.error("schema guard failed:", sql.slice(0, 90), e && e.message); }
  }
  try {
    await db.prepare("INSERT INTO meta(key,value) VALUES('schema',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .bind(String(SCHEMA_VERSION)).run();
  } catch (e) {
    // Not fatal: the in-memory flag still keeps this isolate from repeating the work.
    console.error("schema version not recorded:", e && e.message);
  }
  globalThis.__mkSchemaV = SCHEMA_VERSION;
  globalThis.__mkSchemaFailedAt = 0;
}

async function logEvent(env, userId, name, meta) {
  try {
    await env.DB.prepare("INSERT INTO events(user_id,name,meta,created_at) VALUES(?,?,?,?)")
      .bind(userId, name, meta ? JSON.stringify(meta) : null, nowIso()).run();
  } catch (_) { /* analytics must never break the request */ }
}

// ---------------------------------------------------------------- email
async function sendCodeEmail(env, to, code) {
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) return { sent: false, reason: "email_not_configured" };
  const body = {
    from: env.EMAIL_FROM,
    to: [to],
    subject: `كود الدخول على MintKash: ${code}`,
    html: `<div dir="rtl" style="font-family:system-ui,Segoe UI,Tahoma,sans-serif;line-height:1.9;color:#0B1F1A">
      <p style="font-size:18px;font-weight:700">كود الدخول على MintKash</p>
      <p style="font-size:34px;letter-spacing:8px;font-weight:800;color:#0A8A5F">${code}</p>
      <p>الكود صالح ${CODE_TTL_MIN} دقيقة ولمرة واحدة.</p>
      <p style="color:#61756F;font-size:13px">لو مش إنت اللي طلبته، تجاهل الرسالة.</p>
    </div>`,
  };
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) return { sent: false, reason: `resend_${r.status}` };
  return { sent: true };
}

// ---------------------------------------------------------------- turnstile
async function verifyTurnstile(env, token, ip) {
  // لو السر مش متظبط: السلوك بيتحكم فيه TURNSTILE_ENFORCE.
  // "1" = ارفض كل حاجة (مقفول)، وأي حاجة تانية = اسمح (مفتوح) لحد ما المفاتيح توصل.
  if (!env.TURNSTILE_SECRET) return env.TURNSTILE_ENFORCE === "1" ? false : true;
  if (!token) return false;
  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET);
  form.append("response", token);
  if (ip) form.append("remoteip", ip);
  const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
  const j = await r.json().catch(() => ({}));
  return !!j.success;
}


// ---------------------------------------------------------------- nav + notifications
// Five tabs, and no more. Seven tabs on a 320px phone gave every tab a 22-40px touch area, which
// is a target a thumb misses. The payout is not a tab: it is the big button on the balance screen,
// where the money is. The invite page lives inside the account screen.
const NAV_ITEMS = [
  ["app", "/app", "الحساب"],
  ["discover", "/discover", "اكتشف"],
  ["play", "/play", "العب"],
  ["daily", "/daily", "اليومي"],
  ["balance", "/balance", "الرصيد"],
];

// The two nav bars must be the same bar: same items, same order, same count, one label each.
// "Discover" is the page's own name; calling the English tab "Surveys" made the two languages look
// like two different apps, and it left the English reader with no way to reach /withdraw.
// English words are wider than the Arabic ones, so on a phone the longest three get a shorter twin
// ([full, short]); both are in the HTML and the width decides which one shows. No tab is ever
// dropped to make room.
const NAV_EN = { app: "Account", discover: "Discover", play: "Play", daily: "Daily", balance: "Balance" };
function nav(active, lang = "ar") {
  const links = NAV_ITEMS.map(([k, href, label]) =>
    `<a class="${active === k ? "on" : ""}" href="${href}">${lang === "en" ? (NAV_EN[k] || label) : label}</a>`).join("");
  const bell = '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="#0B1F1A" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>';
  return `<div class="nav"><div class="navscroll">${links}</div><a class="bell" href="/notifications" aria-label="التنبيهات">${bell}<span id="mk-badge" class="badge" hidden></span></a></div>
<script>(function(){var a=document.querySelector('.navscroll a.on');if(a&&a.scrollIntoView){try{a.scrollIntoView({inline:'center',block:'nearest'})}catch(e){}}})();</script>
<script>(function(){fetch('/api/notifications/count').then(function(r){return r.json()}).then(function(j){
  var b=document.getElementById('mk-badge'); if(!b||!j||!j.count) return; b.textContent=j.count>9?'9+':String(j.count); b.hidden=false;
}).catch(function(){});})();</script>`;
}

// A notification is written once and read in whatever language the person is using later, so the
// English twin has to be stored next to the Arabic one. It is stored INSIDE the same columns as
// {"ar":"...","en":"..."} only when a caller supplies it: a call that supplies nothing stores the
// plain string it always stored, byte for byte, so every existing row and every existing caller is
// untouched. notifText() below is the only thing that knows about the wrapper.
async function notify(env, userId, { kind, title, body = null, href = null, titleEn = null, bodyEn = null }) {
  const wrap = (ar, en) => (en == null ? ar : JSON.stringify({ ar, en }));
  try {
    await env.DB.prepare("INSERT INTO notifications(user_id,kind,title,body,href,created_at) VALUES(?,?,?,?,?,?)")
      .bind(userId, kind, wrap(title, titleEn), wrap(body, bodyEn), href, nowIso()).run();
  } catch (_) { /* notifications must never break the request */ }
}

// Read a stored notification title/body in the reader's language. A plain string (every row written
// before this existed, and every caller that passes no English) comes back exactly as it went in.
function notifText(raw, lang = "ar") {
  if (raw == null) return raw;
  const s = String(raw);
  if (s.charAt(0) !== "{") return s;
  try {
    const o = JSON.parse(s);
    if (!o || typeof o !== "object") return s;
    return (lang === "en" ? (o.en ?? o.ar) : (o.ar ?? o.en)) ?? s;
  } catch (_) { return s; }
}

async function unreadCount(env, userId) {
  const r = await env.DB.prepare("SELECT COUNT(*) AS c FROM notifications WHERE user_id=? AND read_at IS NULL").bind(userId).first();
  return r.c || 0;
}

async function notificationsPage(env, userId, lang = "ar") {
  const rows = await env.DB.prepare("SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 40").bind(userId).all();
  const list = rows.results || [];
  const labelAr = { daily: "مكافأة يومية", streak: "الستريك", withdraw: "السحب", account: "الحساب", survey: "استبيان" };
  const labelEn = { daily: "Daily reward", streak: "Streak", withdraw: "Payout", account: "Account", survey: "Survey" };
  const label = lang === "en" ? labelEn : labelAr;
  return shell(L(lang, "التنبيهات · MintKash", "Notifications · MintKash"), `
  ${nav("", lang)}
  <div class="card">
    <h2 style="font-size:19px;margin-bottom:10px">${L(lang, "التنبيهات", "Notifications")}</h2>
    ${list.length ? list.map((n) => `<a class="note ${n.read_at ? "" : "unread"}" href="${n.href || "#"}">
        <div class="note-top"><b dir="auto">${notifText(n.title, lang)}</b><span class="muted" style="font-size:12px">${arDate(n.created_at, lang)}</span></div>
        ${n.body ? `<div class="muted" dir="auto" style="font-size:13px;margin-top:2px">${notifText(n.body, lang)}</div>` : ""}
        <span class="pill" style="margin-top:6px">${label[n.kind] || n.kind}</span>
      </a>`).join("")
      : `<p class="muted">${L(lang, "مفيش تنبيهات لسه. أول ما تستلم مكافأة يومية أو تطلب سحب، هتلاقي التنبيه هنا.", "Nothing here yet. The first time you collect a daily reward or request a payout, the notice lands here.")}</p>`}
  </div>
  <p class="muted" style="margin-top:14px;font-size:13px">${L(lang, "التنبيهات بتتعلّم كمقروءة أول ما تفتح الصفحة.", "Notifications are marked read as soon as you open this page.")}</p>`, "", lang);
}

// ---------------------------------------------------------------- web push sender
function cairoDay(offsetDays = 0) {
  const t = Date.now() + offsetDays * 86400000 + 2 * 3600000; // UTC+2
  return new Date(t).toISOString().slice(0, 10);
}

function b64uBytes(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64uBytes(str) {
  const t = String(str).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(t + "=".repeat((4 - (t.length % 4)) % 4));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function vapidJwt(env, audience) {
  const header = b64uBytes(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = b64uBytes(enc.encode(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: env.VAPID_SUB || "mailto:contact@yallarussi.com",
  })));
  const signingInput = `${header}.${payload}`;
  const pub = unb64uBytes(env.VAPID_PUBLIC_KEY);
  const jwk = { kty: "EC", crv: "P-256", d: env.VAPID_PRIVATE_KEY, x: b64uBytes(pub.slice(1, 33)), y: b64uBytes(pub.slice(33, 65)) };
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(signingInput));
  return `${signingInput}.${b64uBytes(sig)}`;
}

async function hkdfBits(salt, ikm, info, len) {
  const base = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, base, len * 8));
}

async function pushEncrypt(payloadStr, uaPubRaw, authSecret) {
  const as = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPubRaw, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, as.privateKey, 256));
  const keyInfo = new Uint8Array([...enc.encode("WebPush: info\0"), ...uaPubRaw, ...asPubRaw]);
  const ikm = await hkdfBits(authSecret, ecdh, keyInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdfBits(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdfBits(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const plain = new Uint8Array([...enc.encode(payloadStr), 2]);
  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, plain));
  const header = new Uint8Array(5);
  new DataView(header.buffer).setUint32(0, 4096, false);
  header[4] = asPubRaw.length;
  const out = new Uint8Array(salt.length + header.length + asPubRaw.length + ct.length);
  out.set(salt, 0);
  out.set(header, salt.length);
  out.set(asPubRaw, salt.length + header.length);
  out.set(ct, salt.length + header.length + asPubRaw.length);
  return out;
}

async function sendPushTo(env, sub, message) {
  const aud = new URL(sub.endpoint).origin;
  const jwt = await vapidJwt(env, aud);
  const body = await pushEncrypt(JSON.stringify(message), unb64uBytes(sub.p256dh), unb64uBytes(sub.auth));
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      TTL: "86400",
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`,
    },
    body,
  });
  return { status: res.status, gone: res.status === 404 || res.status === 410 };
}

async function runDailyPush(env) {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return { skipped: "push_not_configured" };
  await ensureSchema(env.DB);
  const today = cairoDay(0);
  const rows = await env.DB.prepare(
    `SELECT p.endpoint, p.p256dh, p.auth, u.id AS user_id
       FROM push_subs p JOIN users u ON u.id = p.user_id
      WHERE u.status = 'active'
        AND NOT EXISTS (SELECT 1 FROM daily_claims c WHERE c.user_id = u.id AND c.claim_day = ?)`
  ).bind(today).all();
  const subs = rows.results || [];
  let sent = 0, failed = 0, removed = 0;
  for (const sub of subs) {
    try {
      const r = await sendPushTo(env, sub, {
        title: "مكافأة النهاردة مستنياك",
        body: "افتح MintKash واستلم مكافأة اليوم قبل ما الستريك يرجع من الأول.",
        url: "/daily",
        tag: "daily-reward",
      });
      if (r.gone) {
        await env.DB.prepare("DELETE FROM push_subs WHERE endpoint = ?").bind(sub.endpoint).run();
        removed++;
      } else if (r.status >= 200 && r.status < 300) sent++;
      else failed++;
    } catch (_) { failed++; }
  }
  return { day: today, candidates: subs.length, sent, failed, removed };
}

// أول زيارة في اليوم بتشغّل التنبيهات مرة واحدة بس
async function maybeDailyPush(env) {
  try {
    const today = cairoDay(0);
    const r = await env.DB.prepare("INSERT OR IGNORE INTO push_runs(day, created_at) VALUES(?,?)").bind(today, nowIso()).run();
    if (r.meta && r.meta.changes) await runDailyPush(env);
  } catch (_) { /* ما نكسرش الطلب */ }
}


async function tasksData(env, userId) {
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const today = dayKey();
  const rows = await env.DB.prepare(
    "SELECT name, meta, COUNT(*) AS c FROM events WHERE user_id=? AND created_at >= ? AND name IN ('view','survey_credit','referral') GROUP BY name, meta"
  ).bind(userId, since).all();
  const seen = new Set((rows.results || []).map((r) => r.name + "|" + (r.meta || "")));
  const surveys = await env.DB.prepare("SELECT COUNT(*) AS c FROM surveys WHERE user_id=? AND created_at >= ?").bind(userId, since).first();
  const refs = await env.DB.prepare("SELECT COUNT(*) AS c FROM users WHERE referred_by=?").bind(userId).first();
  const claimed = await env.DB.prepare("SELECT id FROM daily_claims WHERE user_id=? AND claim_day=?").bind(userId, today).first();
  const hasView = (path) => {
    for (const k of seen) if (k.startsWith("view|") && k.includes(path)) return true;
    return false;
  };
  return {
    openApp: true,
    checkBalance: hasView("/balance"),
    browseOffers: hasView("/discover"),
    survey: (surveys.c || 0) >= 1,
    invite: (refs.c || 0) >= 1,
    claimedToday: !!claimed,
  };
}

function tasksCard(t) {
  const rows = [
    ["افتح التطبيق", "بيبدأ يومك ويحسب الستريك", t.openApp, true],
    ["راجع رصيدك", "تعرف مستواك وواقف فين", t.checkBalance, false],
    ["شوف العروض", "تشوف الاستبيانات المتاحة النهاردة", t.browseOffers, false],
    ["خلّص استبيان واحد", "ده اللي بيجيب نقاط أكتر", t.survey, true],
    ["ادعي صاحب", "بتاخد نسبة من أرباحه على طول", t.invite, true],
  ];
  return `<div class="card" style="margin-top:14px">
    <h3 style="font-size:15px;margin-bottom:4px">مهام النهاردة</h3>
    <p class="muted" style="font-size:12.5px;margin-bottom:10px">الاستبيانات هي اللي بتجيب نقاط أكتر. الباقي بيكمّل يومك ويفتح مكافأة الستريك.</p>
    ${rows.map(([label, note, done, pays]) => `<div class="row" style="align-items:flex-start">
      <span>${done ? "✅ " : "⬜ "}${label}<br><span class="muted" style="font-size:12px">${note}${pays ? " · <b>بتدفع</b>" : ""}</span></span>
      <b style="color:${done ? "var(--mint-deep)" : "var(--muted)"};font-size:12.5px">${done ? "تم" : "لسه"}</b>
    </div>`).join("")}
  </div>`;
}

// ---------------------------------------------------------------- shared page bits
// The conversion rate, said the same way on every screen where points appear.
// The numbers that bound a person, in the place they see the rate. Every figure is read from
// LIMITS, the same object the payout code enforces, so the strip cannot drift from the rule.
// It is a two-column fact list rather than one long sentence: at 13px a wrapped run-on line is
// what makes a rules strip unreadable, and an unreadable rule protects nobody.
const rateStrip = (lang) => {
  const w = LIMITS.withdrawals;
  const pts1000 = egp(ptsToPiasters(1000));
  const week = num(w.maxWeekPiasters / 100);
  const month = num(w.monthlyCapPiasters / 100);
  const facts = lang === "en"
    ? [
      `1,000 points = ${pts1000} EGP`,
      `1 point = ${num(PIASTERS_PER_POINT)} piasters`,
      `First payout ${egp(w.minFirstPiasters)} EGP`,
      `After that ${egp(w.minNextPiasters)} EGP`,
      `One payout every ${w.perDay === 1 ? 24 : w.perDay} hours`,
      `Cap ${week} EGP / 7 days · ${month} EGP / 30 days`,
    ]
    : [
      `1,000 نقطة = ${pts1000} جنيه`,
      `1 نقطة = ${num(PIASTERS_PER_POINT)} قروش`,
      `أول سحب ${egp(w.minFirstPiasters)} جنيه`,
      `بعده ${egp(w.minNextPiasters)} جنيه`,
      `سحبة واحدة كل ${w.perDay === 1 ? 24 : w.perDay} ساعة`,
      `سقف ${week} جنيه / 7 أيام · ${month} جنيه / 30 يوم`,
    ];
  const wide = facts.pop();
  return `<div class="rate">${facts.map((f) => `<span class="rf">${f}</span>`).join("")}<span class="rf rf-wide">${wide}</span>
  <a href="/points">${L(lang, "النقطة بكام؟", "What a point is worth")}</a></div>`;
};

const statusPill = (st, lang) => {
  const map = {
    review: [L(lang, "قيد المراجعة", "Under review"), ""],
    requested: [L(lang, "مستني التحويل", "Awaiting transfer"), ""],
    pending: [L(lang, "مستني التحويل", "Awaiting transfer"), ""],
    approved: [L(lang, "اتوافق عليه — جاري التحويل", "Approved — transferring"), ""],
    paid: [L(lang, "اتدفع", "Paid"), ""],
    // Both stored states read «مرفوض» to the user: the request was refused. The stored value stays
    // `failed` so nothing in the ledger or the payout history changes.
    failed: [L(lang, "مرفوض", "Rejected"), "bad"],
    rejected: [L(lang, "مرفوض", "Rejected"), "bad"],
  };
  const [label, cls] = map[st] || [st, ""];
  return `<span class="pill ${cls}">${label}</span>`;
};

const methodLabel = (m, lang) => (m === "instapay" ? L(lang, "إنستاباي", "InstaPay")
  : m === "vodafone" ? L(lang, "فودافون كاش", "Vodafone Cash")
  : m === "fawry" ? L(lang, "فوري", "Fawry") : m);

// ---------------------------------------------------------------- pages
// Every app screen is built here. Cloudflare Web Analytics rides along by default, with the same
// token the marketing site uses, because "zero visits" on the app was zero instrument, not zero
// people: the first real signup on 22 December was invisible. Two screens opt out with
// { analytics: false }: /admin (the operator's own visits are not user data), and every screen that
// takes credentials or payment details - signup, the code screens, and the withdraw form. No analytics
// script runs on a page where someone types a code, a password or a payout number.
const BEACON = `<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token":"93c859c2aba34ed998734e6318da3495"}'></script>`;
const shell = (title, body, extraHead = "", lang = "ar", opts = {}) => `<!DOCTYPE html>
<html lang="${lang}" dir="${dirOf(lang)}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0A8A5F">
${opts.analytics === false ? "" : BEACON}
<link rel="apple-touch-icon" href="/icons/icon-192.png">
<link rel="preconnect" href="https://mintkash.com" crossorigin>
<link rel="preload" href="https://mintkash.com/assets/fonts/plex-arabic-700.woff2" as="font" type="font/woff2" crossorigin>
<script>if('serviceWorker' in navigator){addEventListener('load',()=>navigator.serviceWorker.register('/sw.js'))}</script>${extraHead}
<style>
  /* Same typeface as the marketing site: IBM Plex Sans Arabic, self-hosted, subset per script.
     The app used to ask for 'Cairo' and never load it, so every device silently picked its own
     system Arabic font and the app and the site never looked like one product. */
  @font-face{font-family:'MK Plex';src:url("https://mintkash.com/assets/fonts/plex-arabic-400.woff2") format("woff2");font-weight:400 500;font-style:normal;font-display:swap;unicode-range:U+0600-06FF,U+0750-077F,U+FB50-FDFF,U+FE70-FEFC,U+200C-200F,U+2010-2011,U+204F,U+2E41}
  @font-face{font-family:'MK Plex';src:url("https://mintkash.com/assets/fonts/plex-arabic-600.woff2") format("woff2");font-weight:600;font-style:normal;font-display:swap;unicode-range:U+0600-06FF,U+0750-077F,U+FB50-FDFF,U+FE70-FEFC,U+200C-200F,U+2010-2011,U+204F,U+2E41}
  @font-face{font-family:'MK Plex';src:url("https://mintkash.com/assets/fonts/plex-arabic-700.woff2") format("woff2");font-weight:700 900;font-style:normal;font-display:swap;unicode-range:U+0600-06FF,U+0750-077F,U+FB50-FDFF,U+FE70-FEFC,U+200C-200F,U+2010-2011,U+204F,U+2E41}
  @font-face{font-family:'MK Plex';src:url("https://mintkash.com/assets/fonts/plex-latin-400.woff2") format("woff2");font-weight:400 500;font-style:normal;font-display:swap;unicode-range:U+0000-00FF,U+2000-206F,U+20AC,U+2122,U+2191,U+2212}
  @font-face{font-family:'MK Plex';src:url("https://mintkash.com/assets/fonts/plex-latin-600.woff2") format("woff2");font-weight:600;font-style:normal;font-display:swap;unicode-range:U+0000-00FF,U+2000-206F,U+20AC,U+2122,U+2191,U+2212}
  @font-face{font-family:'MK Plex';src:url("https://mintkash.com/assets/fonts/plex-latin-700.woff2") format("woff2");font-weight:700 900;font-style:normal;font-display:swap;unicode-range:U+0000-00FF,U+2000-206F,U+20AC,U+2122,U+2191,U+2212}
  :root{--ink:#0B1F1A;--muted:#61756F;--mint:#12B981;--mint-deep:#0A8A5F;--wash:#E9F8F1;--line:#E3E8E4;--cream:#FBF8F1}
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:'MK Plex','Cairo','Noto Sans Arabic','Noto Sans Arabic UI',system-ui,-apple-system,'Segoe UI',sans-serif;background:var(--cream);color:var(--ink);line-height:1.8}
  .wrap{max-width:520px;margin:0 auto;padding:28px 20px 60px}
  /* على الشاشات الكبيرة: عمود بعرض محدد على سطح أبيض، مش صفحة فاضية على الجنبين */
  @media (min-width:620px){
    body{background:#F1EBDF}
    .wrap{max-width:480px;background:#fff;border:1px solid var(--line);border-radius:24px;
      margin:32px auto 48px;padding:28px 22px 42px;box-shadow:0 18px 50px rgba(11,31,26,.09)}
  }
  .brand{display:flex;align-items:center;gap:9px;font-weight:800;font-size:20px;margin-bottom:22px}
  .mark{width:32px;height:32px;border-radius:10px;background:linear-gradient(145deg,var(--mint),var(--mint-deep));color:#fff;display:grid;place-items:center;font-weight:800}
  .card{background:#fff;border:1px solid var(--line);border-radius:20px;padding:22px}
  label{display:block;font-size:14px;font-weight:700;margin:14px 0 6px}
  input,select{width:100%;padding:12px 14px;border:1px solid var(--line);border-radius:12px;font:inherit;background:#fff}
  button{width:100%;margin-top:18px;padding:13px;border:0;border-radius:12px;background:linear-gradient(145deg,var(--mint),var(--mint-deep));color:#fff;font:inherit;font-weight:800;cursor:pointer}
  button:disabled{opacity:.5;cursor:not-allowed}
  .muted{color:var(--muted);font-size:13.5px}
  .hint{background:#FFFDF6;border:1px solid #F0E3BE;border-radius:14px;padding:14px 16px;font-size:13.5px;color:#5A4A1F;margin-bottom:18px}
  .balance{font-size:40px;font-weight:800;letter-spacing:-1px}
  /* a money row has to stay readable at 320px: the value is the fact and never breaks across
     lines, the label is the one that wraps if anything has to */
  .row{display:flex;justify-content:space-between;gap:10px;padding:9px 0;border-bottom:1px dashed var(--line);font-size:14px}
  .row>span:first-child{min-width:0}
  .row b{white-space:nowrap}
  .row:last-child{border:0}
  .pill{display:inline-block;font-size:12.5px;font-weight:800;padding:4px 10px;border-radius:999px;background:var(--wash);color:var(--mint-deep)}
  .err{background:#FDECEC;border:1px solid #F5C6C6;color:#8A2020;border-radius:12px;padding:10px 14px;font-size:14px;margin-top:14px}
  a{color:var(--mint-deep)}
  .nav{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin-bottom:16px;align-items:stretch}
  @media (max-width:619px){
    .wrap{padding-bottom:100px}
    .nav{
      position:fixed;inset-inline:0;inset-block-end:0;z-index:40;margin:0;
      display:flex;align-items:stretch;gap:6px;padding:7px 10px calc(7px + env(safe-area-inset-bottom));
      background:#fff;border-block-start:1px solid var(--line);
      box-shadow:0 -10px 26px -20px rgba(11,31,26,.55);
      overflow:hidden;
    }
    /* only the tabs scroll: the bell carries the unread badge and must never be the thing that
       slides off the edge. The .nav prefix is needed to outrank the display:contents below. */
    .nav .navscroll{display:flex;flex:1 1 0;gap:6px;min-width:0;overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:none}
    .nav .navscroll::-webkit-scrollbar{display:none}
    .nav a{flex:0 0 auto;padding:12px 13px;font-size:12.5px}
    .nav .bell{flex:0 0 auto;width:46px}
  }
  /* English tab labels are wider than the Arabic ones, so the row scrolls on a phone. Tighten it
     before it starts cutting words; the script after the nav keeps the active tab centred. */
  @media (max-width:430px){
    .nav{padding-inline:4px;gap:4px}
    .nav .navscroll{gap:4px}
    /* Five equal tabs, each at least 44x44, and the label has to fit inside one of them on a 320px
       phone: that is 51px per tab once the bell takes its 36. 11.5px is what fits without cutting
       a letter off. The .navscroll prefix outranks the plain .nav a rule further down. */
    .nav .navscroll a{flex:1 1 0;padding:11px 2px;font-size:11.5px;min-height:44px;display:flex;align-items:center;justify-content:center}
    .nav .bell{width:36px;font-size:14px}
  }
  .navscroll{display:contents}
  .navscroll::-webkit-scrollbar{display:none}
  .nav a{text-align:center;padding:9px 6px;border-radius:12px;background:#fff;border:1px solid var(--line);font-weight:800;font-size:12.5px;color:var(--muted);text-decoration:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .nav a.on{background:var(--wash);color:var(--mint-deep);border-color:#CFEEDF}
  .chips{display:flex;gap:8px;margin-bottom:14px}
  .chips-3{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}
  .chips-3 .chip{text-align:center;padding:9px 4px;font-size:12.5px;white-space:nowrap}
  /* an empty wall is a state, not a dead end: an icon, one sentence of truth, and two things that
     actually work today */
  .empty-state{text-align:center;padding:26px 18px}
  .empty-ico{width:54px;height:54px;border-radius:18px;background:var(--wash);color:var(--mint-deep);display:grid;place-items:center;margin:0 auto 12px}
  .empty-title{font-weight:800;font-size:16.5px;margin-bottom:4px}
  .empty-actions{display:grid;gap:8px;margin-top:16px}
  .empty-actions .chip{display:block;text-align:center;padding:12px 14px}
  .chip{padding:8px 14px;border-radius:999px;background:#fff;border:1px solid var(--line);font-size:13.5px;font-weight:700;color:var(--muted);text-decoration:none}
  .chip.on{background:var(--ink);color:#fff;border-color:var(--ink)}
  .list{display:grid;gap:10px}
  .offer{display:flex;align-items:center;justify-content:space-between;gap:12px;background:#fff;border:1px solid var(--line);border-radius:16px;padding:14px 16px;text-decoration:none;color:inherit}
  .offer-title{font-weight:800;font-size:15px}
  .offer-meta{font-size:12.5px;color:var(--muted);margin-top:3px}
  .offer-reward{font-weight:800;font-size:17px;color:var(--mint-deep);white-space:nowrap}
  .offer-reward span{font-size:13px;color:var(--muted);margin-inline-start:4px}
  .demo{font-size:12px;font-weight:800;background:#FFE1A8;color:#6B4E00;padding:2px 8px;border-radius:999px;vertical-align:middle;white-space:nowrap}
  .req{padding-inline-start:20px;font-size:14px;color:#22352F}
  .req li{margin-bottom:6px}
  .brand .langsw{margin-inline-start:auto;font-size:12.5px;font-weight:800;color:var(--muted);text-decoration:none;border:1px solid var(--line);border-radius:999px;padding:10px 14px;background:#fff;line-height:1.2}
  .rate{display:grid;grid-template-columns:1fr 1fr;gap:3px 14px;background:var(--ink);color:#fff;border-radius:14px;padding:12px 14px;margin-bottom:14px}
  .rate .rf{font-size:13px;font-weight:700;line-height:1.55;font-variant-numeric:tabular-nums}
  .rate .rf-wide{grid-column:1/-1}
  @media (max-width:380px){.rate{gap:3px 10px;padding:11px 12px}.rate .rf{font-size:12.5px}.row{font-size:13px;gap:8px}}
  .rate a{grid-column:1/-1;color:#7FE7C0;text-decoration:none;font-size:12.5px;margin-top:4px;justify-self:start}
  .streakbox{display:flex;align-items:center;gap:10px;background:var(--wash);border:1px solid #CFEEDF;border-radius:16px;padding:12px 16px;margin-bottom:14px}
  .streakbox b{font-size:22px;color:var(--mint-deep)}
  .proof{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:12px 0;border-bottom:1px dashed var(--line);font-size:14.5px}
  .proof:last-child{border:0}
  .proof .who{font-weight:800}
  .proof .amt{font-weight:800;color:var(--mint-deep);white-space:nowrap}
  .copy{display:flex;gap:8px;margin-top:8px}
  .copy input{font-size:13px;font-family:ui-monospace,Menlo,monospace;direction:ltr}
  .copy button{margin-top:0;width:auto;padding:0 16px;font-size:13px}
  /* the payout is the main action on the balance screen, so it looks like the primary button */
  .short-goal{margin-top:14px;padding:15px;border-radius:12px;background:var(--wash);color:var(--mint-deep);font-weight:800;font-size:15px;text-align:center}
  a.btn{display:block;text-align:center;text-decoration:none;margin-top:14px;padding:15px;border-radius:12px;background:linear-gradient(145deg,var(--mint),var(--mint-deep));color:#fff;font-weight:800;font-size:16px}
  .wall{position:fixed;inset:0;background:#fff;display:flex;flex-direction:column;z-index:9}
  .wall header{display:flex;align-items:center;gap:10px;padding:10px 14px;border-bottom:1px solid var(--line);font-weight:800;font-size:14px}
  .wall header a{margin-inline-start:auto;font-size:13px;text-decoration:none}
  .wall iframe{flex:1;width:100%;border:0}
  .nav .bell{display:grid;place-items:center;position:relative;text-decoration:none;background:#fff;border:1px solid var(--line);border-radius:12px;font-size:15px}
  .nav .bell .badge[hidden]{display:none}
  .nav .bell .badge{position:absolute;top:3px;inset-inline-start:3px;min-width:18px;height:18px;border-radius:999px;background:#D93A3A;color:#fff;font-size:11px;font-weight:800;display:grid;place-items:center;padding:0 4px}
  @media (min-width:620px){
    .nav{display:flex;align-items:stretch;gap:8px}
    .navscroll{display:flex;flex:1 1 auto;gap:6px;min-width:0}
    .nav a{padding:9px 12px}
    .nav .bell{width:44px}
  }
  .nav a{font-size:12.5px;padding:9px 4px}
  .note{display:block;text-decoration:none;color:inherit;border:1px solid var(--line);border-radius:14px;padding:12px 14px;margin-bottom:9px;background:#fff}
  .note.unread{border-color:#BFE9D6;background:#F6FDF9}
  .note-top{display:flex;justify-content:space-between;gap:10px;font-size:14px}
  .steps{display:grid;gap:8px;margin-top:10px}
  .step{display:flex;justify-content:space-between;font-size:13.5px;padding:9px 12px;border:1px solid var(--line);border-radius:12px;background:#fff}
  .step.on{border-color:#BFE9D6;background:#F6FDF9;font-weight:800}
</style></head>
<body dir="${dirOf(lang)}"><div class="wrap">
<div class="brand"><span class="mark">M</span> MintKash
  <a class="langsw" id="mk-lang" href="/lang/en">English</a>
</div>
${body}
<p class="muted" style="text-align:center;margin-top:22px;font-size:12.5px;line-height:2">
  <a style="display:inline-block;padding-block:6px" href="https://mintkash.com/guides/">${L(lang, "الأرقام والشروط كاملة", "All the numbers and terms (AR)")}</a> · <a style="display:inline-block;padding-block:6px" href="https://mintkash.com/faq/">${L(lang, "أسئلة شائعة", "FAQ (AR)")}</a>
</p>
</div>
<script>(function(){var a=document.getElementById('mk-lang');if(!a)return;
  if(document.documentElement.lang==='en'){a.textContent='العربية';a.href='/lang/ar';}})();</script>
</body></html>`;

// The app's front door. Someone arriving here came from a sign-up button, so the page answers
// "what is this" and gives them the three ways on: sign up, the numbers, the site.
function appHomePage(lang = "ar") {
  const L2 = (ar, en) => L(lang, ar, en);
  return shell(L2("MintKash · ابدأ", "MintKash · Start"), `
  <h1 style="font-size:26px;line-height:1.5;letter-spacing:-.4px;margin-bottom:8px">${L2("منصة مكافآت مصرية", "An Egyptian rewards platform")}</h1>
  <p class="muted" style="margin-bottom:16px">${L2(
    "بتجاوب استبيانات قصيرة وبتلعب ألعاب بسيطة، والنقاط بتتجمع في حسابك، وتقدر تسحبها على إنستاباي أو فودافون كاش من 50 جنيه.",
    "You answer short surveys and play simple games, points collect in your account, and you can withdraw by InstaPay or Vodafone Cash from 50 EGP.")}</p>

  ${rateStrip(lang)}

  <div class="card" style="margin-top:16px">
    <h2 style="font-size:19px;margin-bottom:6px">${L2("سجّل", "Sign up")}</h2>
    <p class="muted">${L2("إيميل ورقم موبايل، وكود على إيميلك. مفيش فلوس، ومفيش بطاقة، ومفيش باسورد.", "Email and mobile number, and a code to your email. No money, no card, no password.")}</p>
    <a href="/signup"><button type="submit">${L2("سجّل من هنا", "Sign up here")}</button></a>
  </div>

  <div class="card">
    <h2 style="font-size:19px;margin-bottom:6px">${L2("الأرقام قبل ما تبدأ", "The numbers before you start")}</h2>
    <p class="muted">${L2("النقطة 3 قروش، وأول سحب 50 جنيه، وإيه اللي تقدر تجمعه في اليوم — مكتوب كله بره التطبيق كمان.", "A point is 3 piasters, the first payout is 50 EGP, and what a day can earn — all written outside the app too.")}</p>
    <a class="chip on" href="https://mintkash.com/guides/" style="display:block;text-align:center;margin-top:12px">${L2("الأرقام والشروط", "The numbers and the rules")}</a>
  </div>

  <div class="card">
    <h2 style="font-size:19px;margin-bottom:6px">${L2("الموقع", "The site")}</h2>
    <p class="muted">${L2("الأسئلة الشائعة، والشروط، وسياسة الخصوصية، وإثباتات الدفع.", "FAQ, terms, privacy policy and payout proofs.")}</p>
    <a class="chip" href="https://mintkash.com" style="display:block;text-align:center;margin-top:12px">${L2("mintkash.com", "mintkash.com")}</a>
  </div>

  <div class="hint" style="margin-top:16px">${L2(
    "<b>بصراحة:</b> حائط الاستبيانات لسه مقفول، ومفيش موعد معلن لفتحه. أسرع طريق لأول 50 جنيه دلوقتي هو 45 يوم بالحضور اليومي، أو 33 يوم مع 3 جولات كل يوم.",
    "<b>Plainly:</b> the survey wall is still closed and no date is announced. The fastest road to the first 50 EGP is 45 days of showing up, or 33 days with three game rounds a day.")}</div>

  <p class="muted" style="margin-top:16px;text-align:center;font-size:12.5px">
    <a href="https://mintkash.com/terms/">${L2("الشروط", "Terms")}</a> ·
    <a href="https://mintkash.com/privacy/">${L2("الخصوصية", "Privacy")}</a> ·
    <a href="https://mintkash.com/faq/">${L2("أسئلة شائعة", "FAQ")}</a>
  </p>`, "", lang);
}

function notFoundPage() {
  return shell("الصفحة مش موجودة · MintKash", `
  <div class="card" style="text-align:center;padding:34px 22px">
    <div style="font-size:44px;font-weight:900;letter-spacing:-1px">404</div>
    <p class="muted" style="margin-top:8px">الصفحة اللي بتدور عليها مش موجودة، أو اتنقلت.</p>
    <a class="chip on" href="/app" style="display:inline-block;margin-top:18px;padding:12px 26px">ارجع للتطبيق</a>
  </div>`);
}

// Sign-up is open to everyone by default. Closing it is an explicit act: SIGNUP_CLOSED=1, and then only
// the allowlist gets through, so we can still create accounts while the door is shut. The old SIGNUP_OPEN
// flag is gone on purpose: a door that closes because someone forgot to set a variable is worse than one
// that stays open, and the value left behind in the project is now inert.
function signupAllowed(env, email) {
  if (env.SIGNUP_CLOSED !== "1") return true;
  const list = String(env.SIGNUP_ALLOWLIST || "paselabdallah4@gmail.com").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  return list.includes(String(email || "").trim().toLowerCase());
}

const signupClosed = (env) => env.SIGNUP_CLOSED === "1";

function signupPage(msg = "", siteKey = "", closed = false, lang = "ar") {
  return shell(L(lang, "تسجيل الدخول · MintKash", "Sign in · MintKash"), `
  <h1 style="font-size:26px;line-height:1.5;letter-spacing:-.4px;margin-bottom:8px">${L(lang, "جاوب أسئلة من موبايلك، واجمع نقاط في حسابك", "Answer short surveys on your phone and collect points")}</h1>
  <p class="muted" style="margin-bottom:18px">${L(lang, "الاستبيان بياخد حوالي 10 دقايق، والنقاط بتتجمع في حسابك، وتقدر تسحبها على إنستاباي أو فودافون كاش.", "A survey takes about 10 minutes, the points land in your account, and you can withdraw them by InstaPay or Vodafone Cash.")}</p>

  ${closed ? `<div class="hint">${L(lang, "التسجيل مفتوح للمختبرين بس دلوقتي. بنكمل تجهيز التطبيق، وأول ما نفتح للجميع هتلاقي إعلان هنا.", "Sign-up is open to testers only for now while we finish building. When it opens to everyone you will see it announced here.")}</div>` : ""}
  ${rateStrip(lang)}
  <div class="card" style="margin-bottom:16px">
    <span class="pill">${L(lang, "عينة من الأسئلة", "A sample question")}</span>
    <p style="font-weight:800;margin:10px 0 12px">${L(lang, "بتشتري أونلاين كام مرة في الشهر؟", "How often do you shop online in a month?")}</p>
    <div class="chips chips-3">
      <span class="chip">${L(lang, "مفيش خالص", "Never")}</span>
      <span class="chip">${L(lang, "1–3 مرات", "1–3 times")}</span>
      <span class="chip">${L(lang, "أكتر من 3", "More than 3")}</span>
    </div>
    <p class="muted">${L(lang, "كل سؤال بتجاوبه بيضيف نقاط لحسابك.", "Every question you answer adds points.")}</p>
  </div>

  <div class="card">
    <h2 style="font-size:20px;margin-bottom:6px">${L(lang, "ابدأ أول استطلاع", "Start your first survey")}</h2>
    <p class="muted">${L(lang, "سجّل بالإيميل ورقم الموبايل، وهنبعتلك كود تأكيد. مفيش باسورد تتنساه.", "Sign up with your email and mobile number and we send a confirmation code. No password to forget.")}</p>
    ${msg ? `<div class="err">${msg}</div>` : ""}
    <form method="post" action="/api/signup">
      <label>${L(lang, "الإيميل", "Email")}</label>
      <input name="email" type="email" required autocomplete="email" placeholder="name@example.com">
      <label>${L(lang, "رقم الموبايل (مصري)", "Mobile number (Egypt)")}</label>
      <input name="phone" type="tel" required placeholder="01xxxxxxxxx" pattern="01[0-9]{9}">
      <div id="ts" style="margin-top:14px"></div>
      ${siteKey ? `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
      <div class="cf-turnstile" data-sitekey="${siteKey}" data-theme="light" style="margin-top:12px"></div>` : ""}
      <button type="submit">${L(lang, "ابدأ أول استطلاع", "Start my first survey")}</button>
    </form>
  </div>
  <div class="hint" style="margin-top:16px">${L(lang, "<b>قبل ما تسجّل:</b> أول سحب من 50 جنيه، وبعد كده من 100 جنيه، سحبة واحدة كل 24 ساعة، وبحد أقصى 4000 جنيه في 30 يوم، على إنستاباي أو فودافون كاش. ومفيش أي فلوس بتدفعها إنت في أي خطوة.", "<b>Before you sign up:</b> your first payout is from 50 EGP, then from 100 EGP, one payout per 24 hours, up to 4,000 EGP in 30 days, by InstaPay or Vodafone Cash. You never pay us anything at any step.")}</div>
  <p class="muted" style="margin-top:16px">${L(lang, "بالتسجيل إنت موافق على", "By signing up you accept the")} <a href="/terms">${L(lang, "الشروط", "terms")}</a> ${L(lang, "و", "and")} <a href="/privacy">${L(lang, "الخصوصية", "privacy policy")}</a>.</p>
  `, "", lang, { analytics: false });
}

// Someone who knows a number but not its account should not learn the address from us.
function maskEmail(email) {
  const s = String(email || "");
  const at = s.indexOf("@");
  if (at < 1) return "***";
  return s.slice(0, 1) + "***" + s.slice(at);
}

// A code screen that comes back empty after a submit is a screen that tells the person nothing: they
// assume they typed it wrong, type it again, and burn the code on 400s. Every failure says what
// happened and what to do next.
function verifyNotice(lang, ar, en, href = "/signup", labelAr = "رجوع للتسجيل", labelEn = "Back to sign-up") {
  return shell(L(lang, "تأكيد الكود · MintKash", "Confirm code · MintKash"), `
  <div class="card">
    <h2 style="font-size:19px;margin-bottom:8px">${L(lang, "الكود", "The code")}</h2>
    <p class="muted">${L(lang, ar, en)}</p>
    <p style="margin-top:14px"><a href="${href}" style="display:inline-block;background:var(--mint-deep);color:#fff;padding:12px 18px;border-radius:12px;text-decoration:none;font-weight:800">${L(lang, labelAr, labelEn)}</a></p>
  </div>`, "", lang, { analytics: false });
}

function verifyPage(email, devCode = "", lang = "ar", postEmail = email) {
  return shell(L(lang, "تأكيد الكود · MintKash", "Confirm code · MintKash"), `
  <div class="card">
    <h2 style="font-size:20px;margin-bottom:6px">${L(lang, "اكتب الكود", "Enter the code")}</h2>
    <p class="muted">${L(lang, "بعتناه على", "Sent to")} <span dir="ltr">${email}</span>. ${L(lang, "صالح 15 دقيقة.", "Valid for 15 minutes.")}</p>
    ${devCode ? `<div class="hint">${L(lang, "وضع التطوير: الكود", "Dev mode, code:")} ${devCode}</div>` : ""}
    <form method="post" action="/api/verify">
      <input type="hidden" name="email" value="${postEmail}">
      <input type="hidden" name="lang" value="${lang}">
      <label>${L(lang, "الكود", "Code")}</label>
      <input name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required autofocus>
      <button type="submit">${L(lang, "تأكيد ودخول", "Confirm and sign in")}</button>
    </form>
  </div>`, "", lang, { analytics: false });
}

function dashboardPage(u, stats, withdrawals, daily, env, tasks, lang = "ar") {
  const balance = stats.balance || 0;
  // The wall flag is global, but the wall itself can be open for one account (the allowlist). The
  // dashboard must say what this person can actually do, not what the flag says.
  const wallOpen = wallAllowed(env, u);
  const payoutsOpen = stats.payoutsOpen;
  const min = (stats.withdrawals || 0) === 0 ? MIN_FIRST_WITHDRAW : MIN_NEXT_WITHDRAW;
  const taskRows = tasks ? [
    [L(lang, "افتح التطبيق النهاردة", "Open the app today"), tasks.openApp],
    [L(lang, "خلّص استبيان واحد", "Complete one survey"), tasks.survey],
    [L(lang, "شوف رصيدك", "Check your balance"), tasks.checkBalance],
  ] : [];
  return shell(L(lang, "حسابي · MintKash", "My account · MintKash"), `
  ${nav("app", lang)}
  <div class="card" style="margin-bottom:14px">
    <div class="muted">${L(lang, "رصيدك", "Your balance")}</div>
    <div class="balance">${num(pts(balance))} <span style="font-size:18px;color:var(--muted)">${L(lang, "نقطة", "points")}</span></div>
    <div class="muted" style="font-size:15px">= ${egp(balance)} ${L(lang, "جنيه", "EGP")}</div>
    <div class="row" style="margin-top:12px"><span>${L(lang, "استبيانات مكتملة", "Completed surveys")}</span><b>${cnt(stats.surveys, lang, FORMS.survey.ar, FORMS.survey.en)}</b></div>
    <div class="row"><span>${L(lang, "أصدقاء جابوا نقاط لك", "Friends who earned you points")}</span><b>${cnt(stats.refs || 0, lang, FORMS.friend.ar, FORMS.friend.en)}</b></div>
    <div class="row"><span>${L(lang, "الحساب اتعمل", "Account created")}</span><b>${arDate(u.created_at, lang)}</b></div>
  </div>

  ${rateStrip(lang)}

  <div class="streakbox">
    <div style="flex:1">
      <div class="muted">${L(lang, "ستريكك", "Your streak")}</div>
      <b>${daysInRow(daily.streak, lang)}</b>
      <div class="muted">${daily.claimedToday
        ? L(lang, "استلمت مكافأة النهاردة. كمّل بكرة عشان الستريك يزيد.", "Today's reward is in. Come back tomorrow to keep the streak.")
        : L(lang, `مكافأة النهاردة ${num(daily.nextAmount)} نقطة مستنياك.`, `Today's ${num(daily.nextAmount)}-point reward is waiting.`)}</div>
    </div>
    <a href="/daily" class="chip ${daily.claimedToday ? "" : "on"}">${daily.claimedToday ? L(lang, "شوف", "View") : L(lang, "استلم", "Claim")}</a>
  </div>

  <div class="list" style="margin-bottom:14px">
    <a class="offer" href="/daily">
      <div><div class="offer-title">${daily.claimedToday ? L(lang, "مكافأة النهاردة اتلمت", "Today's reward is in") : L(lang, "استلم مكافأة النهاردة", "Claim today's reward")}</div>
      <div class="offer-meta">${daily.claimedToday ? L(lang, "ارجع بكرة والستريك يزيد", "Come back tomorrow to keep the streak") : L(lang, `+${num(daily.nextAmount)} نقطة دلوقتي`, `+${num(daily.nextAmount)} points right now`)}</div></div>
      <div class="offer-reward">→</div>
    </a>
    <a class="offer" href="/play">
      <div><div class="offer-title">${L(lang, "العب لعبة قصيرة", "Play a short game")}</div>
      <div class="offer-meta">${L(lang, "ألعاب سريعة بتدّي نقاط على طول", "Quick games that pay points right away")}</div></div>
      <div class="offer-reward">→</div>
    </a>
    <a class="offer" href="/invite">
      <div><div class="offer-title">${L(lang, "ادعو صديق", "Invite a friend")}</div>
      <div class="offer-meta">${L(lang, `+${num(REFERRAL_POINTS)} نقطة لك وله بعد أول استبيان`, `+${REFERRAL_POINTS} points each after their first survey`)}</div></div>
      <div class="offer-reward">→</div>
    </a>
    ${wallOpen
      ? `<a class="offer" href="/offers">
          <div><div class="offer-title">${L(lang, "ابدأ استبيان", "Start a survey")}</div>
          <div class="offer-meta">${L(lang, "استبيانات من شركات أبحاث، النقاط بتتحسب على طول", "Surveys from research panels, points credited straight away")}</div></div>
          <div class="offer-reward">→</div>
        </a>`
      : `<div class="offer" style="opacity:.65;cursor:default">
          <div><div class="offer-title">${L(lang, "الاستبيانات — قريب", "Surveys — soon")}</div>
          <div class="offer-meta">${L(lang, "بنربط شبكة الاستبيانات. مش جاهز لسه، ومش هنقول إنه جاهز.", "We are wiring up the survey panel. Not ready yet, and we will not pretend it is.")}</div></div>
          <div class="offer-reward">—</div>
        </div>`}
    <a class="offer" href="/withdraw">
      <div><div class="offer-title">${L(lang, "اطلب سحب", "Request a payout")}</div>
      <div class="offer-meta">${payoutsOpen ? L(lang, `الحد الأدنى ${egp(min)} جنيه`, `Minimum ${egp(min)} EGP`) : L(lang, "السحب لسه مقفول", "Withdrawals are not open yet")}</div></div>
      <div class="offer-reward">→</div>
    </a>
  </div>

  ${taskRows.length ? `<div class="card" style="margin-bottom:14px">
    <h3 style="font-size:15px;margin-bottom:8px">${L(lang, "مهام النهاردة", "Today")}</h3>
    ${taskRows.map(([label, done]) => `<div class="row"><span>${label}</span><b>${done ? "✓" : L(lang, "لسه", "not yet")}</b></div>`).join("")}
  </div>` : ""}

  ${payoutsOpen ? "" : `<div class="hint">${L(lang,
    "السحب لسه مقفول. النقاط بتتجمع في حسابك وبتزيد، وأول ما يبقى فيه إيراد حقيقي هنعلن شروط السحب كاملة قبل ما نفتحه.",
    "Withdrawals are not open yet. Your points keep collecting, and once the platform has real revenue we publish the full payout terms before opening.")}</div>`}

  ${withdrawals.length ? `<div class="card" style="margin-bottom:14px">
    <h2 style="font-size:18px;margin-bottom:8px">${L(lang, "طلبات السحب", "Your payout requests")}</h2>
    ${withdrawals.map((w) => `<div class="row"><span>${egp(w.amount)} ${L(lang, "جنيه", "EGP")} · ${arDate(w.created_at, lang)}${w.paid_ref ? `<br><span class="muted" style="font-size:12px">${L(lang, "رقم العملية", "Reference")}: <span dir="ltr">${w.paid_ref}</span></span>` : ""}${w.status === "failed" && w.fail_reason ? `<br><span class="muted" style="font-size:12px">${w.fail_reason}</span>` : ""}</span>
      <span>${statusPill(w.status, lang)}</span></div>`).join("")}
  </div>` : ""}

  <div class="card" id="mk-push-card" style="display:none">
    <h3 style="font-size:15px;margin-bottom:6px">${L(lang, "تنبيهات الموبايل", "Phone notifications")}</h3>
    <p class="muted" style="font-size:13px">${L(lang, "هنبعتلك تنبيه واحد في اليوم لما مكافأة اليوم تبقى مستنياك. مفيش إعلانات في التطبيق ولا رسايل زيادة.", "One notification a day, when your daily reward is waiting. No ads in the app, and no extra messages.")}</p>
    <button type="button" id="mk-push-btn" style="margin-top:12px">${L(lang, "شغّل التنبيهات", "Turn on notifications")}</button>
    <p class="muted" id="mk-push-state" style="font-size:12.5px;margin-top:8px"></p>
  </div>
  <script>
  (function(){
    var card=document.getElementById('mk-push-card'), btn=document.getElementById('mk-push-btn'), st=document.getElementById('mk-push-state');
    if(!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return;
    var swReg=null, key=null;
    function b64ToU8(b64){var p='='.repeat((4-b64.length%4)%4);var s=(b64+p).replace(/-/g,'+').replace(/_/g,'/');var raw=atob(s);var out=new Uint8Array(raw.length);for(var i=0;i<raw.length;i++)out[i]=raw.charCodeAt(i);return out;}
    fetch('/api/push/key').then(function(r){return r.json()}).then(function(j){
      if(!j||!j.key) return;
      key=j.key; card.style.display='block';
      return navigator.serviceWorker.ready;
    }).then(function(reg){
      if(!reg) return; swReg=reg;
      return reg.pushManager.getSubscription();
    }).then(function(sub){
      if(sub){ btn.textContent='${L(lang, "التنبيهات شغالة ✓", "Notifications are on ✓")}'; st.textContent='${L(lang, "هتلاقي تنبيه على الموبايل لما مكافأة اليوم تستناك.", "You will get one notification when the daily reward is waiting.")}'; return; }
      btn.addEventListener('click', function(){
        st.textContent='${L(lang, "بنطلب الإذن...", "Asking for permission...")}';
        Notification.requestPermission().then(function(perm){
          if(perm!=='granted'){ st.textContent='${L(lang, "لازم تسمح بالإشعارات من إعدادات المتصفح.", "Allow notifications in your browser settings.")}'; return; }
          return swReg.pushManager.subscribe({userVisibleOnly:true, applicationServerKey:b64ToU8(key)})
            .then(function(sub){
              return fetch('/api/push/subscribe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(sub)});
            })
            .then(function(r){
              if(!r.ok) throw new Error('subscribe failed');
              btn.textContent='${L(lang, "التنبيهات شغالة ✓", "Notifications are on ✓")}'; st.textContent='${L(lang, "تمام. هتلاقي تنبيه على الموبايل لما مكافأة اليوم تستناك.", "Done. One notification when the daily reward is waiting.")}';
            })
            .catch(function(){ st.textContent='${L(lang, "حصلت مشكلة في التشغيل. جرّب تاني من كروم.", "Something went wrong. Try again in Chrome.")}'; });
        });
      });
    }).catch(function(){});
  })();
  </script>

  <form method="post" action="/api/logout" style="margin-top:18px">
    <button style="background:#fff;color:var(--muted);border:1px solid var(--line)">${L(lang, "خروج", "Sign out")}</button>
  </form>`, "", lang);
}

const GAME_BOOT_JS = `
<script>
(function(){
  var G = window.MK_GAME || {}, token = G.token || null, posted = false;
  function ls(k, v){ try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, String(v)); } catch(e){ return null; } }
  function out(msg){
    var el = document.getElementById('mk-out');
    if (!el) {
      el = document.createElement('p'); el.id = 'mk-out';
      el.style.cssText = 'margin:16px auto 0;max-width:26ch;font-weight:900;font-size:17px;line-height:1.7;text-align:center;color:#7FE7C0';
      var sc = document.querySelector('.screen.on') || document.body; sc.appendChild(el);
    }
    el.textContent = msg;
  }
  function refresh(){
    fetch('/api/game/start?game=' + encodeURIComponent(G.game), { method: 'POST' })
      .then(function(r){ return r.ok ? r.json() : null; })
      .then(function(j){ if (j && j.nonce) token = j; }).catch(function(){});
  }
  function round(){
    posted = false;
    var n = Number(ls('mk_rounds') || 0) + 1; ls('mk_rounds', n);
    var o = document.getElementById('mk-out'); if (o) o.remove();
    if (!ls('mk_open_at')) ls('mk_open_at', Date.now());
  }
  function interstitial(){
    var now = Date.now(), opened = Number(ls('mk_open_at') || 0), last = Number(ls('mk_ad_at') || 0);
    var n = Number(ls('mk_rounds') || 0);
    if (!G.adKey) return false;
    if (n % 3 !== 0) return false;
    if (now - opened < 30000) return false;
    if (now - last < 120000) return false;
    ls('mk_ad_at', now);
    location.href = '/ad?to=' + encodeURIComponent(G.to);
    return true;
  }
  function report(score){
    if (posted) return; posted = true;
    if (!token) { out('الجولة دي مش متسجلة. ارجع للتطبيق وابدأ من جديد.'); return; }
    var t = token; token = null;
    fetch('/api/game/finish', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: t.nonce, sig: t.sig, score_ms: Math.round(score) }) })
      .then(function(r){ return r.json().then(function(j){ return { ok: r.ok, j: j }; }); })
      .then(function(res){
        var j = res.j || {};
        if (res.ok && j.ok) out(j.points > 0 ? ('+' + j.points + ' نقطة اتضافت لرصيد نقاطك') : (j.note || 'الجولة اتسجلت'));
        else out(j.message || 'الجولة متسجلتش');
        setTimeout(function(){ if (!interstitial()) refresh(); }, 1200);
      })
      .catch(function(){ out('مش قادرين نسجل الجولة. اتأكد من النت وجرب تاني.'); });
  }
  // الألعاب اللي ملهاش هوك نتيجة جاهز (نسخ GameDistribution): زرار ثابت بيظهر بعد
  // المدة المعلنة، وبياخد نفس مكافأة الجولة. العداد اليومي هو اللي بيحمي الفلوس.
  if (G.claimAfter) {
    var started = Date.now(), btn = null;
    function mkClaim(){
      if (btn || posted) return;
      btn = document.createElement('button');
      btn.type = 'button';
      btn.style.cssText = 'position:fixed;inset-inline:16px;bottom:16px;z-index:99;padding:14px;border:0;border-radius:14px;background:linear-gradient(145deg,#12B981,#0A8A5F);color:#fff;font:800 15px Cairo,system-ui,sans-serif;box-shadow:0 8px 24px rgba(11,31,26,.28)';
      btn.textContent = 'استلم ' + G.perRound + ' نقاط للجولة';
      btn.addEventListener('click', function(){ btn.remove(); btn = null; report(0); });
      document.body.appendChild(btn);
    }
    var tick = setInterval(function(){
      if (posted) { clearInterval(tick); if (btn) btn.remove(); return; }
      if (Date.now() - started >= G.claimAfter * 1000) { clearInterval(tick); mkClaim(); }
    }, 1000);
  }
  window.MKRound = round;
  window.MKReport = report;
  window.MKOut = out;
})();
</script>
`;

// ---------------------------------------------------------------- games
// كل لعبة: max = أقصى نتيجة مقبولة، minScore = أقل نتيجة تستاهل نقاط،
// minElapsed = أقل زمن حقيقي لازم يكون عدّى قبل ما نقبل النتيجة.
// كل الألعاب بتدفع نفس المكافأة الثابتة للجولة (GAME_POINTS_PER_ROUND) وبس، وبحد أقصى
// GAME_ROUNDS_PER_DAY جولة في اليوم. مفيش عشوائية ومفيش «العب واكسب» — العداد هو الحماية،
// مش دقة قراءة النتيجة، عشان الجولة الواحدة ما تساويش أكتر من 5 نقاط مهما حصل.
const GAMES = {
  motaharrak:   { title: "متحركش", titleEn: "Don't Move", desc: "حط صباعك على الشاشة وثبّت. أي حركة تخسرك الجولة.", descEn: "Hold your finger still on the screen. Any movement loses the round.", max: 300000, minScore: 10000, minElapsed: 0, unit: "ثانية", unitEn: "sec", scale: 1000, ready: true },
  reaction:     { en: true, title: "رد فعل", titleEn: "Reaction", desc: "دوس على الهدف بأسرع ما تقدر قبل ما يختفي. 30 ثانية.", descEn: "Hit the target as fast as you can before it disappears. 30 seconds.", max: 250, minScore: 8, minElapsed: 24000, unit: "هدف", unitEn: "hits", scale: 1, ready: true },
  "shift-change": { en: true, title: "تغيير الوردية", titleEn: "Shift Change", desc: "قدّم الطلبات للزبائن صح قبل ما الوقت يخلص.", descEn: "Serve the orders correctly before the time runs out.", max: 500, minScore: 0, minElapsed: 45000, claimAfter: 45, unit: "طلب", unitEn: "orders", scale: 1, ready: true },
  snareway:     { en: true, title: "سنيرواي", titleEn: "Snareway", desc: "اجري واتفادى الفخاخ، وكمّل أطول مسافة.", descEn: "Run and dodge the traps, and cover the longest distance.", max: 100000, minScore: 0, minElapsed: 45000, claimAfter: 45, unit: "متر", unitEn: "m", scale: 1, ready: true },
  "full-tray":  { en: true, title: "الصينية", titleEn: "Full Tray", desc: "شيل الصينية ووصّل الأوردرات من غير ما تقع.", descEn: "Carry the tray and deliver the orders without dropping it.", max: 500, minScore: 0, minElapsed: 45000, claimAfter: 45, unit: "طلب", unitEn: "orders", scale: 1, ready: true },
  memory:       { title: "ذاكرة", titleEn: "Memory", desc: "اقلِب الكروت وافتكر مكان الأزواج.", descEn: "Flip the cards and remember where the pairs are.", max: 40, minScore: 3, minElapsed: 24000, unit: "زوج", unitEn: "pairs", scale: 1, ready: false },
  math:         { title: "حساب سريع", titleEn: "Quick Maths", desc: "جاوب على أكبر عدد من العمليات في 30 ثانية.", descEn: "Answer as many sums as you can in 30 seconds.", max: 60, minScore: 5, minElapsed: 24000, unit: "إجابة", unitEn: "answers", scale: 1, ready: false },
  precision:    { title: "دقة", titleEn: "Precision", desc: "وقّف المؤشر جوه المنطقة الصح.", descEn: "Stop the marker inside the right zone.", max: 60, minScore: 5, minElapsed: 24000, unit: "ضربة", unitEn: "hits", scale: 1, ready: false },
};
// اللعب بيدّي نقاط، مش فلوس. التحويل من نقطة لقرش موجود تحت وبيتفعّل لما يبقى فيه إيراد إعلاني حقيقي.
const GAME_POINTS_PER_ROUND = 5;         // نقاط الجولة الواحدة — ثابتة ومعلنة
const GLOBAL_DAILY_POINTS_CAP = 500;     // سقف عام لكل المستخدمين في اليوم
const GLOBAL_DAILY_PIASTERS_CAP = 3000;  // سقف 30 جنيه مكافآت ألعاب في اليوم لكل المنصة
const GAME_ROUNDS_PER_DAY = 3;     // أقصى جولات بتدّي نقاط في اليوم لكل مستخدم
const GAME_STARTS_PER_DAY = 90;    // حد إنشاء الجولات (حماية من السبام)
const GAME_MAX_SEC = 300;          // سقف الزمن لأي جولة (متحركش)

function gameCfg(slug) { return GAMES[slug] || GAMES.motaharrak; }
function gameSecret(env) { return env.GAME_SECRET || env.SESSION_SECRET || "mk-dev-only"; }

// 1 قرش للجولة، 3 جولات في اليوم — قرار main بتاريخ 20 ديسمبر 2026.
// المتغير GAME_REWARD_PIASTERS بيغلب الرقم ده لو اتحط في Pages.
function gameRewardPiasters(env) {
  const raw = env.GAME_REWARD_PIASTERS;
  const n = parseInt(raw === undefined || raw === null || raw === "" ? "1" : String(raw), 10);
  return Number.isFinite(n) && n >= 0 ? n : 1;
}

async function sessionUser(env, request) {
  const userId = await readSession(env, request);
  if (!userId) return null;
  const u = await env.DB.prepare("SELECT id FROM users WHERE id=?").bind(userId).first();
  return u ? userId : null;
}

async function gameSig(env, nonce, userId, issuedAt) {
  return hmac(gameSecret(env), nonce + "|" + userId + "|" + issuedAt);
}

async function gameToken(env, userId, slug) {
  const game = GAMES[slug] ? slug : "motaharrak";
  const nonce = crypto.randomUUID();
  const issuedAt = nowIso();
  const sig = await gameSig(env, nonce, userId, issuedAt);
  const expires = new Date(Date.now() + 20 * 60 * 1000).toISOString();
  await env.DB.prepare(
    "INSERT INTO game_sessions(user_id,nonce,issued_at,expires_at,created_at,game) VALUES(?,?,?,?,?,?)"
  ).bind(userId, nonce, issuedAt, expires, nowIso(), game).run();
  return { nonce, sig, expires_at: expires, game };
}

async function globalPointsToday(env) {
  const r = await env.DB.prepare(
    "SELECT COALESCE(SUM(reward),0) AS s FROM game_sessions WHERE reward>0 AND substr(used_at,1,10)=?"
  ).bind(dayKey()).first();
  return (r && r.s) || 0;
}

async function userPoints(env, userId) {
  const r = await env.DB.prepare("SELECT COALESCE(points,0) AS p FROM users WHERE id=?").bind(userId).first();
  return (r && r.p) || 0;
}

async function gameStats(env, userId) {
  const rows = await env.DB.prepare(
    "SELECT game, COALESCE(MAX(score_ms),0) AS b, COUNT(*) AS n FROM game_sessions WHERE user_id=? AND used_at IS NOT NULL AND score_ms IS NOT NULL GROUP BY game"
  ).bind(userId).all();
  const best = {};
  let rounds = 0;
  for (const r of rows.results || []) { best[r.game || "motaharrak"] = r.b; rounds += r.n; }
  const today = dayKey();
  const paid = await env.DB.prepare(
    "SELECT COUNT(*) AS c, COALESCE(SUM(reward),0) AS s FROM game_sessions WHERE user_id=? AND reward>0 AND substr(used_at,1,10)=?"
  ).bind(userId, today).first();
  return {
    best,
    rounds,
    paidToday: (paid && paid.c) || 0,
    pointsToday: (paid && paid.s) || 0,
    points: await userPoints(env, userId),
  };
}

async function handleGameFinish(env, request, userId) {
  await ensureSchema(env.DB);
  let b = {};
  try { b = await request.json(); } catch (_) { return json({ ok: false, message: "طلب غلط" }, 400); }
  const nonce = String(b.nonce || "");
  const sig = String(b.sig || "");
  const score = Math.round(Number(b.score_ms || 0));
  if (!nonce || !sig || !Number.isFinite(score) || score <= 0) {
    return json({ ok: false, message: "بيانات الجولة ناقصة" }, 400);
  }
  const row = await env.DB.prepare("SELECT * FROM game_sessions WHERE nonce=?").bind(nonce).first();
  if (!row || Number(row.user_id) !== Number(userId)) {
    return json({ ok: false, message: "الجولة دي مش معروفة" }, 400);
  }
  if (row.used_at) return json({ ok: false, message: "الجولة دي اتسجلت قبل كده" }, 409);
  const expect = await gameSig(env, row.nonce, row.user_id, row.issued_at);
  if (expect !== sig) return json({ ok: false, message: "توقيع الجولة غلط" }, 403);
  if (Date.parse(row.expires_at) < Date.now()) {
    return json({ ok: false, message: "الجولة انتهت صلاحيتها، ابدأ من جديد" }, 409);
  }
  const cfg = gameCfg(row.game);
  const elapsed = Date.now() - Date.parse(row.issued_at);

  let reject = null;
  if (cfg.minElapsed && elapsed < cfg.minElapsed) reject = "الجولة لسه ما خلصتش. كمّل اللعب شوية وبعدها استلم.";
  else if (score > cfg.max) reject = "النتيجة أكبر من الحد المسموح";
  else if (row.game === "motaharrak" && score > elapsed + 2000) reject = "النتيجة مش منطقية، الجولة اترفضت";
  if (reject) {
    await env.DB.prepare("UPDATE game_sessions SET used_at=?, score_ms=NULL, reward=0 WHERE nonce=?")
      .bind(nowIso(), nonce).run();
    await logEvent(env, userId, "game_reject", { nonce, game: row.game, score, elapsed, why: reject });
    return json({ ok: false, message: reject }, 400);
  }

  const finalScore = Math.min(score, cfg.max);
  let reward = 0;
  let note = "";
  if (GAME_POINTS_PER_ROUND <= 0) {
    note = "النقاط لسه مش مفتوحة. اللعبة شغالة للتسلية.";
  } else if (cfg.minScore > 0 && finalScore < cfg.minScore) {
    note = "النتيجة أقل من الحد اللي بياخد نقاط. جرّب تاني.";
  } else {
    const g = await gameStats(env, userId);
    const usedGlobally = await globalPointsToday(env);
    if (g.paidToday >= GAME_ROUNDS_PER_DAY) {
      note = "وصلت لحد جولات النهاردة. ارجع بكرة.";
    } else if (usedGlobally >= GLOBAL_DAILY_POINTS_CAP) {
      note = "وصلنا لسقف نقاط النهاردة في التطبيق كله. النقاط ترجع بكرة.";
    } else if (GLOBAL_DAILY_PIASTERS_CAP > 0 && ptsToPiasters(usedGlobally + GAME_POINTS_PER_ROUND) > GLOBAL_DAILY_PIASTERS_CAP) {
      note = "وصلنا لسقف مكافآت النهاردة. ارجع بكرة.";
    } else {
      reward = GAME_POINTS_PER_ROUND;
    }
  }
  // Claim the round atomically. The check above ("row.used_at") is a read, and two parallel finishes
  // can both pass it; only the UPDATE that finds used_at IS NULL wins, and only the winner credits.
  const claim = await env.DB.prepare("UPDATE game_sessions SET used_at=?, score_ms=?, reward=? WHERE nonce=? AND used_at IS NULL")
    .bind(nowIso(), finalScore, reward, nonce).run();
  const won = Number((claim && claim.meta && claim.meta.changes) || 0) === 1;
  if (!won) {
    await logEvent(env, userId, "game_race_lost", { nonce, reward });
    return json({ ok: false, message: "الجولة دي اتسجلت قبل كده" }, 409);
  }
  if (reward > 0) {
    await env.DB.prepare("INSERT OR IGNORE INTO ledger(user_id,delta,kind,ref,created_at) VALUES(?,?,?,?,?)")
      .bind(userId, ptsToPiasters(reward), "game", nonce, nowIso()).run();
    // النقاط بتظهر للمستخدم جوه صفحة اللعب نفسها. مفيش إشعار في الجرس:
    // الجرس معناه «فيه حاجة محتاجالك»، والنقطة مش كده.
    await env.DB.prepare("UPDATE users SET points=COALESCE(points,0)+? WHERE id=?").bind(reward, userId).run();
  }
  await logEvent(env, userId, "game_finish", { game: row.game, score: finalScore, reward, note });
  const after = await gameStats(env, userId);
  return json({ ok: true, score: finalScore, unit: cfg.unit, points: reward, points_total: after.points, note, best: after.best[row.game] || finalScore });
}

// سكربت مشترك بيتحقن في كل لعبة: تسجيل النتيجة + الإعلان البيني
function gameBoot(env, token, slug, lang) {
  const cfg = gameCfg(slug);
  // No adKey: the between-games interstitial is gated on it, and the app serves no ads.
  const payload = { token, game: slug, lang: lang === "en" ? "en" : "ar", adKey: null, to: "/game/" + slug, claimAfter: cfg.claimAfter || 0, perRound: GAME_POINTS_PER_ROUND };
  return "<script>window.MK_GAME=" + JSON.stringify(payload) + ";</script>\n" + GAME_BOOT_JS + "\n";
}

function playPage(env, g, lang = "ar") {
  const per = GAME_POINTS_PER_ROUND;
  const maxPts = per * GAME_ROUNDS_PER_DAY;
  const left = Math.max(0, GAME_ROUNDS_PER_DAY - g.paidToday);
  const cards = Object.keys(GAMES).map(function (slug) {
    const cfg = GAMES[slug];
    // an English-only game is not shown in an Arabic app: it undercuts the whole positioning
    if (cfg.enOnly) return "";
    // and the mirror image: a game with no English inside it is not offered to an English reader.
    // Offering it is a promise the game breaks on the next tap. games/README.md has the rule; the
    // flag and the files are kept in step by tests/guards.mjs.
    if (lang === "en" && !cfg.en) return "";
    const best = g.best[slug];
    const unit = lang === "en" ? (cfg.unitEn || cfg.unit) : cfg.unit;
    const bestTxt = best ? (best / cfg.scale).toFixed(cfg.scale === 1 ? 0 : 1) + " " + unit : L(lang, "لسه مفيش", "none yet");
    const title = lang === "en" ? (cfg.titleEn || cfg.title) : cfg.title;
    const titleSub = lang === "en" ? "" : (cfg.titleEn ? `<span class="muted" style="font-size:11.5px;font-weight:700;display:block" dir="ltr">${cfg.titleEn}</span>` : "");
    const desc = lang === "en" ? (cfg.descEn || cfg.desc) : cfg.desc;
    if (!cfg.ready) {
      return `<div class="card" style="margin-top:12px;opacity:.72">
      <div class="row" style="border:0;padding-top:0"><h2 style="font-size:18px;margin:0">${title}${titleSub}</h2><span class="pill">${L(lang, "قريبًا", "Soon")}</span></div>
      <p class="muted" style="font-size:13px;margin-top:6px">${desc}</p></div>`;
    }
    return `<div class="card" style="margin-top:12px">
    <div class="row" style="border:0;padding-top:0"><h2 style="font-size:18px;margin:0">${title}${titleSub}</h2><span class="pill">${L(lang, "أفضل نتيجة", "Best score")}: ${bestTxt}</span></div>
    <p class="muted" style="font-size:13px;margin-top:6px">${desc}</p>
    <a class="chip on" href="/game/${slug}" style="display:block;text-align:center;margin-top:12px">${L(lang, `العب · ${per} نقاط للجولة`, `Play · ${per} points a round`)}</a></div>`;
  }).join("");
  return shell(L(lang, "العب · MintKash", "Play · MintKash"), `
  ${nav("play", lang)}  <div class="card">
    <div class="muted">${L(lang, "بدل الألعاب النهاردة", "Today's game allowance")}</div>
    <div class="balance">${left} <span style="font-size:16px;color:var(--muted)">${L(lang, `من ${GAME_ROUNDS_PER_DAY} جولات باقية`, `of ${GAME_ROUNDS_PER_DAY} rounds left`)}</span></div>
    <div class="muted" style="font-size:15px">${L(lang, `${per} نقاط للجولة · أقصى ${maxPts} نقطة في اليوم (${egp(ptsToPiasters(maxPts))} جنيه)`, `${per} points a round · up to ${maxPts} points a day (${egp(ptsToPiasters(maxPts))} EGP)`)}</div>
    <div class="row" style="margin-top:12px"><span>${L(lang, "خدت النهاردة من الألعاب", "Earned from games today")}</span><b>${both(ptsToPiasters(g.pointsToday), lang)}</b></div>
    <div class="row"><span>${L(lang, "نقاطك كلها", "Your game points, all time")}</span><b>${g.points}</b></div>
  </div>

  <div class="card">
    <h3 style="font-size:15px;margin-bottom:8px">${L(lang, "الطريق لأول سحب", "The road to your first payout")}</h3>
    ${(() => { const a = daysToFirstPayout(), b = daysToFirstPayout({ games: true }); return `
    <div class="row"><span>${L(lang, "بالحضور اليومي بس", "Showing up every day only")}</span><b>${cnt(a.days, lang, FORMS.day.ar, FORMS.day.en)} · ${egp(a.piasters)} ${L(lang, "جنيه", "EGP")}</b></div>
    <div class="row"><span>${L(lang, "ومع 3 جولات كل يوم", "Plus three game rounds a day")}</span><b>${cnt(b.days, lang, FORMS.day.ar, FORMS.day.en)} · ${egp(b.piasters)} ${L(lang, "جنيه", "EGP")}</b></div>`; })()}
    <p class="muted" style="font-size:13px;margin-top:10px">${L(lang, "الأرقام دي محسوبة من سلّم المكافأة وقواعد الألعاب، مش متوسطات. <b>والاستبيانات هي مصدر الكسب الأساسي، وبتفتح قريب.</b>", "These numbers come from the reward ladder and the game rules, not averages. <b>Surveys are the main source of earnings, and they open soon.</b>")}</p>
  </div>

  <div class="hint">
    ${L(lang, "لو جولة ما خدتش نقاط، التطبيق هيقولك السبب على طول: الجولة لسه ما خلصتش، أو وصلت لحد جولات النهاردة. مفيش نقاط بتضيع في السكوت.", "If a round pays nothing, the app tells you why straight away: the round was not finished, or you hit today's round limit. Nothing is lost in silence.")}
  </div>

  ${cards}

  <p class="muted" style="margin-top:14px;font-size:12.5px">${L(lang, "السحب على إنستاباي أو فودافون كاش: أول سحب من 50 جنيه، وبعد كده من 100 جنيه، سحبة واحدة كل 24 ساعة.", "Payouts go to InstaPay or Vodafone Cash: 50 EGP on the first, 100 EGP after that, one payout every 24 hours.")}</p>`, "", lang);
}

function adInterstitialPage(env, to) {
  const safe = /^\/[a-z0-9\/_-]*$/i.test(to || "") ? to : "/play";
  return shell("إعلان · MintKash", `
  <div style="text-align:center;padding-top:8px">
    <p class="muted" style="font-size:13px">فاصل قصير، وبعدين نرجّعك للعب.</p>
      <a class="chip on" href="${safe}" style="display:inline-block;margin-top:16px;padding:12px 26px">كمّل اللعب</a>
    <p class="muted" id="mk-back" style="font-size:12.5px;margin-top:10px">هنرجعك للّعب بعد 4 ثانية</p>
  </div>
  <script>
  (function(){
    var n = 4, el = document.getElementById('mk-back');
    var t = setInterval(function(){
      n--; if (n <= 0) { clearInterval(t); location.replace(${JSON.stringify(safe)}); return; }
      el.textContent = 'هنرجعك للّعب بعد ' + n + ' ثانية';
    }, 1000);
  })();
  </script>`);
}

// ---------------------------------------------------------------- handlers
async function uniqueRefCode(env) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (let attempt = 0; attempt < 8; attempt++) {
    let code = "";
    for (const b of crypto.getRandomValues(new Uint8Array(6))) code += alphabet[b % alphabet.length];
    const clash = await env.DB.prepare("SELECT id FROM users WHERE ref_code=?").bind(code).first();
    if (!clash) return code;
  }
  return "MK" + Date.now().toString(36).toUpperCase().slice(-6);
}

async function handleSignup(env, request, lang = "ar") {
  const ip = request.headers.get("CF-Connecting-IP") || "";
  const cf = request.cf || {};
  const form = await request.formData();
  const emailRaw = String(form.get("email") || "").trim().toLowerCase();
  const email = normalizeEmail(emailRaw);
  const phone = String(form.get("phone") || "").replace(/[^0-9]/g, "");
  const tsToken = String(form.get("cf-turnstile-response") || "");

  await ensureSchema(env.DB);
  // Caps come from limits(); the staging suite overrides them there, production leaves them unset.
  const lim = limits(env);
  const DEVICE_CAP = lim.signup.deviceCap;
  const IP_CAP = lim.signup.ipCapPerDay;
  const err = (msgAr, msgEn, code, closed) => html(signupPage(L(lang, msgAr, msgEn), env.TURNSTILE_SITE_KEY, closed, lang), code);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return err("الإيميل مش صحيح.", "That email is not valid.", 400);
  if (!signupAllowed(env, email)) return err("التسجيل مقفول مؤقتًا. بنكمل تجهيز التطبيق وهنفتحه للجميع قريب.", "Sign-up is closed for now while we finish building. It opens to everyone soon.", 403, true);
  if (!/^01[0-9]{9}$/.test(phone)) return err("رقم الموبايل لازم يكون 11 رقم ويبدأ بـ01.", "The mobile number must be 11 digits and start with 01.", 400);
  if (!(await verifyTurnstile(env, tsToken, ip))) return err("فشل التحقق إنك مش روبوت. جرّب تاني.", "The human check failed. Try again.", 400);

  // بصمة الجهاز من كوكي HttpOnly بيحطه السيرفر (مش حقل في الفورم يقدر أي حد يزوّره)
  const deviceId = cookieGet(request, "mk_d") || crypto.randomUUID();
  const devCookie = { "Set-Cookie": cookieSet("mk_d", deviceId, 31536000) };

  // Two lookups, because they answer different questions. The email says who this is; the phone only
  // says which numbers are already spoken for. An account is reachable with either one, and the login
  // code always goes to the address on the account, never to an address the caller typed. That rule is
  // the whole of the security here.
  // Raw as well as normalised, so a row created before normalisation still answers to the address
  // its owner types.
  const byEmail = await env.DB.prepare("SELECT * FROM users WHERE email=? OR email=?").bind(email, emailRaw).first();
  const byPhone = await env.DB.prepare("SELECT * FROM users WHERE phone=?").bind(phone).first();
  const account = byEmail || byPhone || null;
  let userId;
  let preCode = null;         // a code sent before the row existed, for a brand-new account
  let preSent = null;
  let destEmail = email;      // where the code goes
  let masked = false;         // true when that is not the address they typed, so we do not print it
  if (account) {
    if (byEmail && byPhone && byEmail.id !== byPhone.id) {
      // A real conflict: this number belongs to a different account than this address.
      return err("الرقم ده مسجّل على حساب تاني. سجّل دخول بنفس الإيميل والرقم اللي سجلت بيهم، أو استخدم رقمك.",
        "That number is on a different account. Sign in with the email and number you signed up with, or use your own number.", 409);
    }
    userId = account.id;
    destEmail = account.email;
    masked = String(account.email).toLowerCase() !== email;
  } else {
    // حدود قبل إنشاء حساب جديد: ٢ لكل جهاز، و٥ لكل IP في ٢٤ ساعة
    const devCount = await env.DB.prepare("SELECT COUNT(*) AS c FROM users WHERE device_hash=?").bind(deviceId).first();
    if ((devCount && devCount.c ? devCount.c : 0) >= DEVICE_CAP) {
      // The phone number is what actually stops a second account; this is the second line. A refusal
      // nobody can see is a refusal nobody can review, so it is recorded with the facts a human needs
      // to tell a shared family phone from a farm.
      await logEvent(env, null, "signup_refused", {
        reason: "device_cap", cap: DEVICE_CAP, on_device: devCount.c,
        device: deviceId.slice(0, 12), ip: ip || null, domain: email.split("@")[1] || null,
      });
      return html(signupPage(L(lang, "الجهاز ده عليه حسابين خلاص. سجّل دخول بالحساب اللي عندك.", "This device already has two accounts. Sign in with the one you have."), env.TURNSTILE_SITE_KEY, false, lang), 429, devCookie);
    }
    const ipCount = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM users WHERE signup_ip=? AND created_at>=?"
    ).bind(ip, new Date(Date.now() - 86400000).toISOString()).first();
    if ((ipCount && ipCount.c ? ipCount.c : 0) >= IP_CAP) {
      await logEvent(env, null, "signup_refused", {
        reason: "ip_cap", cap: IP_CAP, from_ip: ipCount.c, ip: ip || null, domain: email.split("@")[1] || null,
      });
      return html(signupPage(L(lang, "عدد الحسابات من الشبكة دي وصل الحد النهاردة. جرّب بكرة.", "The sign-up limit for this network is reached for today. Try tomorrow."), env.TURNSTILE_SITE_KEY, false, lang), 429, devCookie);
    }
    // The code goes out before the row exists. An account that cannot receive its code is a person
    // stuck on a screen they cannot finish, and a row that can never be used is worse than no row:
    // on 2026-12-21 a signup whose mail bounced left exactly that, and answered 503.
    const ipCodes = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM email_codes c JOIN users u ON u.id=c.user_id WHERE u.signup_ip=? AND c.created_at>=?"
    ).bind(ip, new Date(Date.now() - 3600_000).toISOString()).first();
    if ((ipCodes && ipCodes.c ? ipCodes.c : 0) >= lim.signup.codePerIpHour) {
      await logEvent(env, null, "code_refused", { reason: "ip_cap", ip, count: ipCodes.c, before_account: true });
      return err("طلبات كتير من الشبكة دي. جرّب بعد شوية.", "Too many requests from this network. Try again a little later.", 429);
    }
    preCode = String(Math.floor(100000 + Math.random() * 900000));
    preSent = await sendCodeEmail(env, email, preCode);
    if (!preSent.sent && env.DEV_SHOW_CODE !== "1") {
      await logEvent(env, null, "signup_blocked", { reason: "email_unsent", ...preSent, domain: email.split("@")[1] || null });
      return html(signupPage(L(lang, "مش قادرين نبعت الإيميل دلوقتي. جرّب بعد شوية.", "We cannot send email right now. Try again shortly."), env.TURNSTILE_SITE_KEY, false, lang), 503);
    }

    const refCode = String(cookieGet(request, "mk_ref") || "").trim().toUpperCase();
    const referrer = refCode
      ? await env.DB.prepare("SELECT id, device_hash, signup_ip FROM users WHERE ref_code=?").bind(refCode).first()
      : null;
    // Who may pay a referral. One shared signal is not fraud: Egypt runs on CGNAT, and a family phone
    // is normal. Both together — the same device and the same address — is the same person paying
    // themselves, and that is the only combination that stops the bonus. One signal alone is paid and
    // flagged for a human to look at.
    let paysReferral = !!referrer;
    if (referrer) {
      const sameDevice = !!(referrer.device_hash && referrer.device_hash === deviceId);
      const sameIp = !!(referrer.signup_ip && ip && referrer.signup_ip === ip);
      if (sameDevice && sameIp) {
        paysReferral = false;
        await logEvent(env, null, "referral_skipped", {
          reason: "same_device_and_ip", ref_code: refCode, ip: ip || null, device: deviceId.slice(0, 12),
        });
      } else if (sameDevice || sameIp) {
        await logEvent(env, null, "referral_flagged", {
          signal: sameDevice ? "device" : "ip", ref_code: refCode, ip: ip || null,
          device: sameDevice ? deviceId.slice(0, 12) : null,
        });
      }
    }
    const myCode = await uniqueRefCode(env);
    const res = await env.DB.prepare(
      "INSERT INTO users(email,phone,email_verified,created_at,signup_ip,device_hash,asn,country,referred_by,ref_code) VALUES(?,?,0,?,?,?,?,?,?,?)"
    ).bind(email, phone, nowIso(), ip, deviceId, cf.asn || null, cf.country || null,
      paysReferral && referrer ? referrer.id : null, myCode).run();
    userId = res.meta.last_row_id;
    await logEvent(env, userId, "signup", { country: cf.country || null, ref: referrer ? refCode : null });
    // A referral that silently pays nobody reads as "no referrals are happening". Record every
    // signup that carried no usable code so the count is visible the next morning.
    if (!paysReferral) {
      await logEvent(env, userId, "referral_skipped", {
        ref_code: refCode || null,
        had_cookie: !!refCode,
        ua: String(request.headers.get("User-Agent") || "").slice(0, 120),
        country: cf.country || null,
      });
    }
    await notify(env, userId, {
      kind: "account",
      title: "أهلاً بيك في MintKash",
      body: "ابدأ بأول استبيان، واستلم مكافأة اليوم من صفحة اليومي.",
      titleEn: "Welcome to MintKash",
      bodyEn: "Start with your first survey, then collect today's reward from the Daily page.",
      href: "/daily",
    });
  }

  // Rate limits. One code per account per 60 seconds, then hourly ceilings per account and per
  // network, so this flow cannot be used to probe addresses or numbers at scale. The ceilings are
  // env-overridable so staging can be opened up without touching production's values.
  const shown = maskEmail(destEmail);
  const maskedPage = () => html(signupPage(L(lang,
    `لو الرقم ده على حساب، بعتنا الكود على ${shown}. سجّل دخول بالإيميل ده.`,
    `If that number is on an account, we sent the code to ${shown}. Sign in with that address.`),
    env.TURNSTILE_SITE_KEY, false, lang), 200, devCookie);
  const perAccountCap = lim.signup.codePerAccountHour;
  const perIpCap = lim.signup.codePerIpHour;
  const last = await env.DB.prepare(
    "SELECT created_at FROM email_codes WHERE user_id=? ORDER BY id DESC LIMIT 1"
  ).bind(userId).first();
  const hourAgo = new Date(Date.now() - 3600_000).toISOString();
  if (last && Date.now() - new Date(last.created_at).getTime() < lim.signup.codeCooldownSec * 1000) {
    return masked ? maskedPage() : html(verifyPage(destEmail, "", lang), 200, devCookie);
  }
  const perAccount = await env.DB.prepare(
    "SELECT COUNT(*) AS c FROM email_codes WHERE user_id=? AND created_at>=?"
  ).bind(userId, hourAgo).first();
  if ((perAccount && perAccount.c ? perAccount.c : 0) >= perAccountCap) {
    await logEvent(env, userId, "code_refused", { reason: "account_cap", ip, count: perAccount.c, cap: perAccountCap });
    return err("بعتنا كودات كتير على الحساب ده. جرّب بعد شوية.", "Too many codes for this account in the last hour. Try again a little later.", 429);
  }
  // The network ceiling is for people trying to open accounts in bulk, not for people signing in.
  // A login code goes to the address already on the account: knowing the network gets you nothing,
  // and on CGNAT (which is most of Egypt) one address is thousands of real people. Counting logins
  // here locked real users out of their own accounts. The per-account ceiling above still stops
  // anyone flooding one inbox.
  // Both paths keep a ceiling; only the number differs. An unverified account is still opening
  // itself, so the network ceiling stays tight (12/hour). A verified account is signing in, where the
  // per-account ceiling (6/hour) and the 60-second cooldown are the real guards, so its network
  // ceiling is 60/hour: high enough that no real person on a carrier CGNAT reaches it, low enough
  // that one address cannot quietly ask for codes on account after account.
  const established = !!(account && Number(account.email_verified) === 1);
  const ipCap = established ? lim.signup.codePerIpHourLogin : perIpCap;
  if (ipCap > 0) {
    const perIp = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM email_codes c JOIN users u ON u.id=c.user_id WHERE u.signup_ip=? AND c.created_at>=?"
    ).bind(ip, hourAgo).first();
    if ((perIp && perIp.c ? perIp.c : 0) >= ipCap) {
      await logEvent(env, userId, "code_refused", { reason: "ip_cap", ip, count: perIp.c, cap: ipCap, scope: established ? "login" : "unverified" });
      return err("طلبات كتير من الشبكة دي. جرّب بعد شوية.", "Too many requests from this network. Try again a little later.", 429);
    }
  }

  const code = preCode || String(Math.floor(100000 + Math.random() * 900000));
  await env.DB.prepare(
    "INSERT INTO email_codes(user_id,code_hash,expires_at,used,created_at) VALUES(?,?,?,0,?)"
  ).bind(userId, await sha256Hex(code), new Date(Date.now() + CODE_TTL_MIN * 60_000).toISOString(), nowIso()).run();

  const sent = preCode ? preSent : await sendCodeEmail(env, destEmail, code);
  await logEvent(env, userId, "code_sent", { ...sent, to_account: masked, supplied_email_matched: !masked });

  // When the code went to an address the caller did not type, answer without a form: the address on
  // the account is not ours to publish to whoever knows the number, and a hidden field would leak it
  // anyway. They recognise the masked address, retype it, and the same code still works.
  if (masked) return maskedPage();

  // DEV_SHOW_CODE=1 prints the code on screen instead of emailing it. Production keeps it at 0.
  if (!sent.sent && env.DEV_SHOW_CODE === "1") return html(verifyPage(destEmail, code, lang), 200, devCookie);
  if (!sent.sent) return html(signupPage(L(lang, "مش قادرين نبعت الإيميل دلوقتي. جرّب بعد شوية.", "We cannot send email right now. Try again shortly."), env.TURNSTILE_SITE_KEY, false, lang), 503);
  return html(verifyPage(destEmail, "", lang), 200, devCookie);
}

async function handleVerify(env, request, lang = "ar") {
  const form = await request.formData();
  const emailRaw = String(form.get("email") || "").trim().toLowerCase();
  const email = normalizeEmail(emailRaw);
  const code = String(form.get("code") || "").trim();
  if (String(form.get("lang") || "") === "en") lang = "en";
  const u = await env.DB.prepare("SELECT * FROM users WHERE email=? OR email=?").bind(email, emailRaw).first();
  if (!u) return html(verifyNotice(lang, "مفيش حساب بالعنوان ده. ابدأ التسجيل من الأول.",
    "No account with that address. Start again from sign-up."), 404);

  const row = await env.DB.prepare(
    "SELECT * FROM email_codes WHERE user_id=? AND used=0 ORDER BY id DESC LIMIT 1"
  ).bind(u.id).first();
  if (!row) {
    // Already confirmed and the code is spent: send them to the account, not back into the form.
    if (Number(u.email_verified) === 1) {
      return html(verifyNotice(lang, "الكود ده اتستخدم خلاص وحسابك متأكد. افتح حسابك من هنا.",
        "That code has already been used and your account is confirmed. Open your account.",
        "/app", "افتح حسابي", "Open my account"), 200);
    }
    return html(verifyNotice(lang, "مفيش كود صالح للحساب ده. اطلب كود جديد من صفحة التسجيل.",
      "There is no valid code for this account. Request a new one from the sign-up page."), 400);
  }
  if (new Date(row.expires_at) < new Date()) {
    return html(verifyNotice(lang, "الكود ده انتهت صلاحيته (١٥ دقيقة). اطلب كود جديد من صفحة التسجيل.",
      "That code has expired (15 minutes). Request a new one from the sign-up page."), 400);
  }
  // per-account cap: 10 failed attempts in the last hour
  // The answer this guard needs is "ten or more?", never the exact number, so it stops reading at
  // eleven rows instead of counting a whole hour of failures. Same decision, bounded cost.
  const fails = await env.DB.prepare(
    "SELECT COUNT(*) AS c FROM (SELECT 1 FROM events WHERE user_id=? AND name='verify_fail' AND created_at >= ? LIMIT 11)"
  ).bind(u.id, new Date(Date.now() - 3600000).toISOString()).first();
  if ((fails && fails.c ? fails.c : 0) >= 10) {
    return html(verifyNotice(lang, "محاولات كتير غلط. استنى شوية وبعدين اطلب كود جديد.",
      "Too many wrong attempts. Wait a little, then request a new code."), 429);
  }

  if (row.code_hash !== (await sha256Hex(code))) {
    // per-code cap: five wrong tries burn the code
    const attempts = ((row.attempts || 0) + 1);
    if (attempts >= 5) {
      await env.DB.prepare("UPDATE email_codes SET used=1, attempts=? WHERE id=?").bind(attempts, row.id).run();
    } else {
      await env.DB.prepare("UPDATE email_codes SET attempts=? WHERE id=?").bind(attempts, row.id).run();
    }
    await logEvent(env, u.id, "verify_fail", { attempts });
    if (attempts >= 5) {
      return html(verifyNotice(lang, "الكود ده اتقفل بعد ٥ محاولات غلط. اطلب كود جديد من صفحة التسجيل.",
        "That code was closed after five wrong attempts. Request a new one from the sign-up page."), 400);
    }
    return html(verifyNotice(lang, `الكود مش صح. فاضل ${5 - attempts} محاولة قبل ما الكود يتقفل.`,
      `That code is not right. ${5 - attempts} attempt(s) left before it closes.`), 400);
  }

  await env.DB.batch([
    env.DB.prepare("UPDATE email_codes SET used=1 WHERE id=?").bind(row.id),
    env.DB.prepare("UPDATE users SET email_verified=1, last_seen_at=? WHERE id=?").bind(nowIso(), u.id),
  ]);
  await logEvent(env, u.id, "verified");
  if (!u.ref_code) {
    try { await env.DB.prepare("UPDATE users SET ref_code=? WHERE id=?").bind(await uniqueRefCode(env), u.id).run(); } catch (_) {}
  }

  const session = await makeSession(env, u.id);
  return new Response(null, {
    status: 303,
    headers: { Location: "/app", "Set-Cookie": cookieSet("mk_s", session, SESSION_DAYS * 86400) },
  });
}

async function userStats(env, userId) {
  const balanceRow = await env.DB.prepare("SELECT COALESCE(SUM(delta),0) AS b FROM ledger WHERE user_id=?").bind(userId).first();
  const surveyRow = await env.DB.prepare("SELECT COUNT(*) AS c FROM surveys WHERE user_id=?").bind(userId).first();
  const monthSpent = await env.DB.prepare(
    `SELECT COALESCE(SUM(amount),0) AS s FROM withdrawals WHERE user_id=? AND status IN (${OPEN_STATUS_SQL},'paid') AND created_at >= ?`
  ).bind(userId, new Date(Date.now() - 30 * 86400_000).toISOString()).first();
  const pending = await env.DB.prepare(
    `SELECT COUNT(*) AS c FROM withdrawals WHERE user_id=? AND status IN (${OPEN_STATUS_SQL})`
  ).bind(userId).first();
  const openAmount = await env.DB.prepare(
    `SELECT COALESCE(SUM(amount),0) AS p FROM withdrawals WHERE user_id=? AND status IN (${OPEN_STATUS_SQL})`
  ).bind(userId).first();
  const wCount = await env.DB.prepare("SELECT COUNT(*) AS c FROM withdrawals WHERE user_id=?").bind(userId).first();
  const refs = await env.DB.prepare("SELECT COUNT(*) AS c FROM referrals WHERE referrer_id=?").bind(userId).first();
  const refPts = await env.DB.prepare("SELECT COALESCE(SUM(amount),0) AS s FROM referrals WHERE referrer_id=? AND credited_at IS NOT NULL").bind(userId).first();
  const balance = balanceRow.b || 0;
  const open = openAmount.p || 0;
  return {
    balance,
    available: Math.max(0, balance - open),
    surveys: surveyRow.c || 0,
    monthSpent: monthSpent.s || 0,
    pending: pending.c || 0,
    openAmount: open,
    withdrawals: wCount.c || 0,
    refs: refs.c || 0,
    refPoints: pts(refPts.s || 0),
    payoutsOpen: payoutsOpen(env),
    wallOpen: env.SURVEY_WALL_OPEN === "1",
  };
}

// ---------------------------------------------------------------- payout review
// Every payout a person has to move by hand anyway, so "review" is not extra work: it is the state
// that says a human has not looked yet. It exists so the app can say so to the user instead of
// showing a request that looks like it is being paid.
//
// The reasons are written for a person reading the admin queue. They are also what the user sees, so
// each one has a plain sentence in `reviewLabel`.
const REVIEW_REASONS = {
  first_payout: ["أول سحبة على الحساب", "first payout on the account"],
  large: ["المبلغ كبير", "large amount"],
  new_account: ["الحساب لسه جديد", "new account"],
  new_wallet: ["محفظة جديدة على الحساب", "wallet new to the account"],
  flagged_account: ["الحساب عليه علامة", "account is flagged"],
  frequent: ["سحوبات كتيرة في وقت قصير", "many payouts in a short time"],
  weekly_cap: ["قرب سقف الأسبوع", "near the weekly ceiling"],
};

function reviewLabel(reason, lang = "ar") {
  const row = REVIEW_REASONS[String(reason || "").trim()];
  return row ? L(lang, row[0], row[1]) : "";
}

/** Decide whether this payout waits for a human. Returns an array of reason keys (empty = no wait). */
async function reviewReasonsFor(env, user, stats, { amount, walletNorm }) {
  const lim = limits(env);
  const reasons = [];
  if (!stats.withdrawals) reasons.push("first_payout");
  if (amount >= lim.withdrawals.largePiasters) reasons.push("large");
  const ageDays = (Date.now() - new Date(user.created_at || 0).getTime()) / 86400_000;
  if (ageDays < lim.review.newAccountDays) reasons.push("new_account");
  if (lim.review.flaggedAccount && String(user.status || "active") === "flagged") reasons.push("flagged_account");
  if (lim.review.newWallet) {
    // Only a wallet this account has already been paid on counts as known. The first payout is
    // already reviewed for being the first; a changed wallet after that is the interesting one.
    const known = await env.DB.prepare(
      "SELECT id FROM withdrawals WHERE user_id=? AND status='paid' AND REPLACE(REPLACE(wallet,' ',''),'-','')=? LIMIT 1"
    ).bind(user.id, walletNorm).first();
    if (stats.withdrawals > 0 && !known) reasons.push("new_wallet");
  }
  const weekAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
  const week = await env.DB.prepare(
    "SELECT COUNT(*) AS c FROM withdrawals WHERE user_id=? AND status<>'failed' AND created_at >= ?"
  ).bind(user.id, weekAgo).first();
  if ((week && week.c ? week.c : 0) + 1 >= lim.withdrawals.perWeek) reasons.push("frequent");
  return reasons;
}

/** A stable, human-quotable reference. The user reads it back to us; we never ask for the row id. */
const publicRef = (id) => `MK-${String(id).padStart(6, "0")}`;

// A payout approved and then never paid holds the user's money open forever: `available` is
// `balance - open`, so an `approved` row that nobody finishes is money the user can see and cannot
// touch. It is worse than a failure, because nothing says so. Any honest transfer settles in days,
// so an approval older than RELEASE_AFTER_DAYS (7 by default) is released: the hold is lifted, the
// decision is written down, and the user is told. No ledger row is written, because no money moved
// at request time; what changes is the hold, and that is recorded in withdrawal_reviews + events.
//
// It runs at most once an hour, not on every request that reaches it. One of its two call sites is a
// page load - GET /admin - and a GET that writes is a GET that turns a refresh into a write on
// `withdrawals`; at real volume every panel load becomes a possible write and a possible lock. The
// marker lives in `meta`; a request inside the hour reads one primary-key row and writes nothing.
// The sweep is idempotent (the UPDATE carries `AND status='approved'`), so the rare double run after
// a race costs a second pass and nothing else.
// Next step, before real volume: move the call to a Cron Trigger (`[triggers] crons = ["0 * * * *"]`)
// and drop both call sites, so no request can trigger it at all.
const RELEASE_MIN_GAP_MS = 3600_000;
async function releaseStaleApprovals(env) {
  const days = Number(env.RELEASE_AFTER_DAYS || 7);
  if (!Number.isFinite(days) || days <= 0) return 0;
  const nowMs = Date.now();
  const marker = await env.DB.prepare("SELECT value FROM meta WHERE key='last_release_run'").first();
  const lastRun = marker ? Number(marker.value) : 0;
  if (Number.isFinite(lastRun) && lastRun > 0 && nowMs - lastRun < RELEASE_MIN_GAP_MS) return 0;
  const cutoff = new Date(nowMs - days * 86400_000).toISOString();
  const rows = await env.DB.prepare(
    "SELECT id,user_id,amount,public_ref,COALESCE(reviewed_at,created_at) AS since FROM withdrawals " +
    "WHERE status='approved' AND COALESCE(reviewed_at,created_at) < ? ORDER BY id LIMIT 200"
  ).bind(cutoff).all();
  let released = 0;
  let failed = 0;
  for (const w of (rows && rows.results) || []) {
    const now = nowIso();
    // One bad row must not take the rest with it, and must not vanish either. The UPDATE below is
    // what lifts the hold, so by the time anything else can throw the money is already available -
    // which means a silent skip would leave a release nobody was told about. Every skip writes a
    // row to `events`, because that is the only place anyone would ever learn it happened.
    try {
      const daysAr = String(days).replace(/[0-9]/g, (d) => "٠١٢٣٤٥٦٧٨٩"[Number(d)]);
      const reason = "اتفك الحجز تلقائيًا: الطلب اتوافق عليه من " + daysAr + " يوم ولسه ما اتدفعش.";
      const upd = await env.DB.prepare(
        "UPDATE withdrawals SET status='failed', decided_at=?, fail_reason=? WHERE id=? AND status='approved'"
      ).bind(now, reason, w.id).run();
      if (!upd || !upd.meta || !upd.meta.changes) continue;
      await env.DB.prepare("INSERT INTO withdrawal_reviews(withdrawal_id,action,note,actor,created_at) VALUES(?,?,?,?,?)")
        .bind(w.id, "released", "auto: " + days + "d after approval", "system", now).run();
      await logEvent(env, w.user_id, "withdraw_released", { id: w.id, ref: w.public_ref || null, amount: w.amount, days });
      await notify(env, w.user_id, {
        kind: "withdraw",
        title: "طلب سحبك اتفك حجزه",
        body: `الطلب ${w.public_ref || w.id} كان متوافق عليه من ${daysAr} يوم ولسه ما اتدفعش، ففكّينا الحجز ورصيدك رجع متاح. تقدر تطلبه تاني.`,
        href: "/withdraw",
      });
      released++;
    } catch (err) {
      failed++;
      let status = "unknown";
      try {
        const again = await env.DB.prepare("SELECT status FROM withdrawals WHERE id=?").bind(w.id).first();
        status = (again && again.status) || "missing";
      } catch (_) { /* the row itself is unreadable; the event below still says so */ }
      try {
        await logEvent(env, w.user_id, "withdraw_release_row_failed", {
          id: w.id,
          ref: w.public_ref || null,
          amount: w.amount,
          status,
          error: String((err && err.message) || err).slice(0, 300),
        });
      } catch (_) { /* logging must never turn one failed row into a failed sweep */ }
    }
  }
  // Record the run, whether or not it released anything: the point is that the next hour of page
  // loads writes nothing at all.
  await env.DB.prepare(
    "INSERT INTO meta(key,value) VALUES('last_release_run',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
  ).bind(String(nowMs)).run();
  if (released || failed) await logEvent(env, null, "withdraw_release_sweep", { released, failed, days });
  return released;
}

async function handleWithdraw(env, request, userId, lang = "ar") {
  await ensureSchema(env.DB);
  // أي حجز مفتوح بلا نهاية بيتفك قبل أي حساب للرصيد المتاح.
  await releaseStaleApprovals(env);
  const u = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(userId).first();
  const stats = await userStats(env, userId);
  const back = (msg) => new Response(null, { status: 303, headers: { Location: "/withdraw?err=" + encodeURIComponent(msg) } });

  if (!payoutsOpen(env)) return back(L(lang, "السحوبات لسه مقفولة.", "Withdrawals are not open yet."));
  if (String(u.status || "active") === "banned") return back(L(lang, "الحساب ده موقوف. كلّم الدعم.", "This account is suspended. Contact support."));

  const form = await request.formData();
  const rawAmount = String(form.get("amount") || "0").replace(/[^0-9.]/g, "");
  const amount = Math.round(Number(rawAmount) * 100);
  const method = String(form.get("method") || "");
  const wallet = String(form.get("wallet") || "").trim();
  const fullName = String(form.get("full_name") || "").trim();
  const optIn = form.get("show_proof") ? 1 : 0;

  const min = (stats.withdrawals || 0) === 0 ? MIN_FIRST_WITHDRAW : MIN_NEXT_WITHDRAW;
  if (!["instapay", "vodafone"].includes(method)) return back(L(lang, "اختار طريقة السحب.", "Choose a payout method."));

  if (amount > (stats.available || 0)) return back(L(lang, "المبلغ أكبر من رصيدك المتاح.", "That is more than your available balance."));
  if (stats.monthSpent + amount > MONTHLY_CAP_PIASTERS)
    return back(L(lang, "تجاوزت سقف السحب الشهري.", "That would pass the monthly payout cap."));
  if (fullName.length < 6) return back(L(lang, "اكتب الاسم بالكامل زي ما هو على الحساب.", "Enter the full name registered on that account."));
  if (method === "vodafone" && !/^01[0-9]{9}$/.test(wallet.replace(/[^0-9]/g, "")))
    return back(L(lang, "رقم فودافون كاش لازم يكون 11 رقم ويبدأ بـ01.", "A Vodafone Cash number must be 11 digits and start with 01."));
  if (method === "instapay" && wallet.replace(/\s/g, "").length < 6)
    return back(L(lang, "اكتب عنوان إنستاباي صح (مثال: name@instapay).", "Enter a valid InstaPay address (for example name@instapay)."));

  // The first payout has to land on a wallet on the number the account signed up with. Without this,
  // a farm of invented phone numbers can collect referral bonuses and pour every one of them into a
  // single wallet; with it, every account that takes money is backed by a wallet someone actually
  // holds. It costs nothing, it applies to the first payout only, and after that the person is free
  // to use another wallet of their own.
  const paidBefore = await env.DB.prepare(
    "SELECT COUNT(*) AS c FROM withdrawals WHERE user_id=? AND status='paid'"
  ).bind(userId).first();
  if (((paidBefore && paidBefore.c) || 0) === 0) {
    const walletDigits = wallet.replace(/[^0-9]/g, "");
    const accountPhone = String(u.phone || "").replace(/[^0-9]/g, "");
    const matches = method === "vodafone"
      ? walletDigits === accountPhone
      : walletDigits.includes(accountPhone);
    if (!accountPhone || !matches) {
      await logEvent(env, userId, "withdraw_refused", { reason: "first_wallet_mismatch", method, amount });
      return back(L(lang,
        `أول سحبة لازم تكون على رقم حسابك (${accountPhone}). بعد أول سحبة تقدر تستخدم محفظة تانية.`,
        `Your first payout must go to the number on your account (${accountPhone}). After the first payout you can use another wallet.`));
    }
  }

  // One payout per user per day. Checked BEFORE the minimum, because the minimum doubles after the
  // first payout: a second request the same day would otherwise be refused with "your minimum is
  // 100 EGP" when the real reason is that today's payout is already in. A refusal has to name the
  // rule the user actually hit. The amount checks above stay first, because a request larger than
  // the balance is refused on its own merits whatever day it is.
  const today = cairoDay(0);
  const todayRow = await env.DB.prepare(
    "SELECT id FROM withdrawals WHERE user_id=? AND (day=? OR created_at >= ?)"
  ).bind(userId, today, `${today}T00:00:00.000Z`).first();
  if (todayRow) return back(L(lang, "سحبة واحدة كل 24 ساعة. جرّب بكرة.", "One payout per 24 hours. Try again tomorrow."));

  if (!Number.isFinite(amount) || amount < min)
    return back(L(lang, `الحد الأدنى لسحبتك ${egp(min)} جنيه.`, `Your minimum is ${egp(min)} EGP.`));

  const walletNorm = wallet.replace(/[\s-]/g, "");
  const walletTaken = await env.DB.prepare(
    "SELECT id FROM withdrawals WHERE REPLACE(REPLACE(wallet,' ',''),'-','')=? AND user_id<>? LIMIT 1"
  ).bind(walletNorm, userId).first();
  if (walletTaken) return back(L(lang, "رقم المحفظة ده مسجّل على حساب تاني. كل رقم محفظة لحساب واحد بس.", "That wallet is already on another account. One wallet per account."));

  // Weekly ceiling: a count and a value, both from limits(). Checked after the daily rule so a
  // second request in one day is still refused by the rule the user actually hit.
  const lim = limits(env);
  const weekAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
  const weekRow = await env.DB.prepare(
    "SELECT COUNT(*) AS c, COALESCE(SUM(amount),0) AS s FROM withdrawals WHERE user_id=? AND status<>'failed' AND created_at >= ?"
  ).bind(userId, weekAgo).first();
  if ((weekRow && weekRow.c ? weekRow.c : 0) >= lim.withdrawals.perWeek)
    return back(L(lang, `الحد ${lim.withdrawals.perWeek} سحبات في أي ٧ أيام. جرّب بعد كام يوم.`, `The limit is ${lim.withdrawals.perWeek} payouts in any 7 days. Try again in a few days.`));
  if ((weekRow && weekRow.s ? weekRow.s : 0) + amount > lim.withdrawals.maxWeekPiasters)
    return back(L(lang, `سقف السحب ${egp(lim.withdrawals.maxWeekPiasters)} جنيه في أي ٧ أيام.`, `The payout ceiling is ${egp(lim.withdrawals.maxWeekPiasters)} EGP in any 7 days.`));

  // A payout that needs a human says so from the first screen. `review` is that state; `requested`
  // means the checks let it through and it is waiting for the transfer, not for a decision.
  const reasons = await reviewReasonsFor(env, u, stats, { amount, walletNorm });
  const status = reasons.length ? "review" : "requested";
  let wid = null;
  try {
    const ins = await env.DB.prepare(
      "INSERT INTO withdrawals(user_id,amount,method,wallet,status,created_at,full_name,proofs_opt_in,day,review_reason) VALUES(?,?,?,?,?,?,?,?,?,?)"
    ).bind(userId, amount, method, wallet, status, nowIso(), fullName, optIn, today, reasons.join(",") || null).run();
    wid = ins.meta.last_row_id;
    if (wid) {
      // The public reference is derived from the row id, so it is stable, unique and quotable.
      await env.DB.prepare("UPDATE withdrawals SET public_ref=? WHERE id=?").bind(publicRef(wid), wid).run();
      if (reasons.length) await logEvent(env, userId, "withdraw_review", { id: wid, reasons, amount, method });
    }
  } catch (err) {
    // The unique index on (user_id, day) guards against two parallel requests both passing the
    // balance check. A double-tap deserves the rule the UI already states, not a 500.
    if (/UNIQUE/i.test(String((err && err.message) || err))) {
      await logEvent(env, userId, "withdraw_blocked", { reason: "same_day", amount, method });
      return back(L(lang, "سحبة واحدة كل 24 ساعة. جرّب بكرة.", "One payout per 24 hours. Try again tomorrow."));
    }
    throw err;
  }
  await notify(env, userId, {
    kind: "withdraw",
    title: reasons.length ? "طلب سحب اتسجل وهو قيد المراجعة" : "طلب سحب اتسجل",
    body: reasons.length
      ? `الطريقة: ${methodLabel(method, "ar")}. المرجع: ${publicRef(wid)}. بنراجع الطلب وبنحوّل، وهتلاقي رقم العملية هنا أول ما ندفع.`
      : `الطريقة: ${methodLabel(method, "ar")}. المرجع: ${publicRef(wid)}. هتلاقي رقم العملية هنا أول ما ندفع.`,
    href: "/withdraw",
  });
  await logEvent(env, userId, "withdraw_request", { id: wid, ref: publicRef(wid), amount, method, optIn, status, reasons });

  return new Response(null, { status: 303, headers: { Location: "/withdraw?ok=1" } });
}

async function handleCpxPostback(env, request, url) {
  // CPX sends: status, trans_id, user_id, amount_local, amount_usd, offer_id, hash, ip_click.
  // Same rules as every other provider: a shared secret over the transaction, a real transaction id,
  // a positive amount, and one door for the credit. Every refusal is written down with its reason.
  const p = url.searchParams;
  const status = p.get("status");
  const transId = (p.get("trans_id") || "").trim();
  const userId = Number(p.get("user_id"));
  const amountLocal = Math.round(Number(p.get("amount_local") || "0") * 100);
  const hash = p.get("hash") || "";
  const decide = (decision, extra) =>
    logEvent(env, null, "cpx_postback_" + decision,
      Object.assign({ transaction_id: transId || null, user_id: userId || null, amount_local: amountLocal || null }, extra || {}));
  await ensureSchema(env.DB);

  if (!env.CPX_SECURE_KEY) {
    await decide("rejected", { reason: "not_configured" });
    return json({ ok: false, error: "not_configured" }, 503);
  }
  if (!transId || !userId) {
    await decide("rejected", { reason: "missing_ids" });
    return json({ ok: false, error: "bad_request" }, 400);
  }
  const expect = await sha256Hex(`${transId}-${userId}-${env.CPX_SECURE_KEY}`);
  if (hash.toLowerCase() !== expect.toLowerCase()) {
    await decide("rejected", { reason: "bad_hash" });
    return json({ ok: false, error: "bad_hash" }, 403);
  }
  if (status !== "1") {
    await decide("ignored", { reason: "not_completed" });
    return json({ ok: true, ignored: "not_completed" });
  }
  const lim = limits(env);
  if (!Number.isFinite(amountLocal) || amountLocal <= 0) {
    await decide("rejected", { reason: "no_amount" });
    return json({ ok: false, error: "no_amount" }, 400);
  }
  if (amountLocal > lim.surveys.maxPointsPerPostback * PIASTERS_PER_POINT) {
    await env.DB.prepare("INSERT INTO tr_orphans(transaction_id,reward,partner_id,payload,reason,created_at) VALUES(?,?,?,?,?,?)")
      .bind(transId, Math.round(amountLocal / PIASTERS_PER_POINT), null, url.toString().slice(0, 500), "cpx_over_cap", nowIso()).run();
    await decide("rejected", { reason: "over_cap" });
    return json({ ok: true, status: "over_cap", cap: lim.surveys.maxPointsPerPostback });
  }
  await ensureSchema(env.DB);
  const result = await creditSurvey(env, userId, {
    provider: "cpx", transactionId: transId, piasters: amountLocal, method: "cpx_sha256",
  });
  await decide(result.credited ? "credited" : (result.duplicate ? "duplicate" : "refused"), { reason: result.reason || null });
  return json({ ok: true, status: result.credited ? "credited" : (result.duplicate ? "duplicate" : "refused") });
}

async function handleAdmin(env, request, url) {
  const qsToken = url.searchParams.get("token") || "";
  const cookieToken = (request.headers.get("Cookie") || "").split(/;\s*/)
    .map((c) => c.split("="))
    .filter((p) => p[0] === "mk_admin")
    .map((p) => decodeURIComponent(p.slice(1).join("=") || ""))[0] || "";
  const token = request.headers.get("X-Admin-Token") || cookieToken || qsToken;
  if (!env.ADMIN_TOKEN || token !== env.ADMIN_TOKEN) return html(shell("لوحة الإدارة", `<div class="card">مش مسموح.</div>`, "", "ar", { analytics: false }), 403);
  if (qsToken) return new Response(null, { status: 303, headers: { Location: "/admin", "Set-Cookie": `mk_admin=${encodeURIComponent(qsToken)}; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=43200` } });
  // The schema first: the sweep reads the `meta` marker, and a fresh database has no table yet.
  await ensureSchema(env.DB);
  await releaseStaleApprovals(env);

  if (request.method === "POST") {
    const form = await request.formData();
    const id = Number(form.get("id"));
    const action = String(form.get("action"));
    const paidRef = String(form.get("paid_ref") || "").trim();
    const reason = String(form.get("reason") || "").trim();
    const now = nowIso();
    const w = await env.DB.prepare("SELECT * FROM withdrawals WHERE id=?").bind(id).first();
    if (!w) return new Response(null, { status: 303, headers: { Location: "/admin?err=notfound" } });
    // Every decision is written twice on purpose: a row a person can read back, and an event the
    // watcher counts. A payout panel that only changes a status is a panel nobody can audit.
    const record = async (act, note) => {
      await env.DB.prepare("INSERT INTO withdrawal_reviews(withdrawal_id,action,note,actor,created_at) VALUES(?,?,?,?,?)")
        .bind(id, act, note || null, "admin", now).run();
      await logEvent(env, w.user_id, "withdraw_" + act, { id, ref: w.public_ref || null, note: note || null, amount: w.amount });
    };

    if (action === "approve") {
      // Review -> approved. No money moves here: approving says a human looked, paying says money
      // left. Keeping them apart is what stops an approval click from being mistaken for a transfer.
      await env.DB.prepare(
        "UPDATE withdrawals SET status='approved', reviewed_at=?, reviewed_by=? WHERE id=? AND status IN ('review','requested','pending')"
      ).bind(now, "admin", id).run();
      await record("approved", reason || null);
      await notify(env, w.user_id, {
        kind: "withdraw",
        title: "سحبك اتوافق عليه",
        body: `المرجع: ${w.public_ref || id}. جاري التحويل، وهتلاقي رقم العملية هنا أول ما يتم.`,
        href: "/withdraw",
      });
    } else if (action === "pay") {
      if (!paidRef) return new Response(null, { status: 303, headers: { Location: "/admin?err=ref" } });
      // The payout leaves the account the moment it is paid, so the ledger records it: one row,
      // delta = -amount, kind 'withdraw', in the same batch as the status change. The partial unique
      // index on (ref) where kind='withdraw' makes the insert idempotent, so a second click changes
      // no status and adds no row. Only an approved payout can be paid: `pay` on a request nobody
      // approved would skip the review this whole state exists for.
      await env.DB.batch([
        env.DB.prepare("UPDATE withdrawals SET status='paid', decided_at=?, paid_ref=? WHERE id=? AND status='approved'")
          .bind(now, paidRef, id),
        env.DB.prepare(
          "INSERT OR IGNORE INTO ledger(user_id,delta,kind,ref,created_at) " +
          "SELECT user_id,-amount,'withdraw',?,? FROM withdrawals WHERE id=? AND status='paid'"
        ).bind("wd:" + id, now, id),
      ]);
      const after = await env.DB.prepare("SELECT status FROM withdrawals WHERE id=?").bind(id).first();
      if (after && after.status === "paid") {
        // The invitee's first real payout is what turns their referral bonus into money.
        await payReferralsForReferee(env, w.user_id);
        await record("paid", paidRef);
        await notify(env, w.user_id, {
          kind: "withdraw",
          title: "سحبك اتدفع",
          body: `الطريقة: ${methodLabel(w.method, "ar")} · المرجع: ${w.public_ref || id} · رقم العملية: ${paidRef}`,
          href: "/withdraw",
        });
      }
    } else if (action === "fail") {
      await env.DB.prepare(
        "UPDATE withdrawals SET status='failed', decided_at=?, fail_reason=? WHERE id=? AND status IN ('review','requested','pending','approved')"
      ).bind(now, reason || "مرفوض", id).run();
      await record("failed", reason || null);
      await notify(env, w.user_id, {
        kind: "withdraw",
        title: "طلب سحبك ما اتنفذش",
        body: reason ? `السبب: ${reason}. رصيدك رجع زي ما كان.` : "رصيدك رجع زي ما كان. كلّمنا لو في حاجة مش واضحة.",
        href: "/withdraw",
      });
    }
    return new Response(null, { status: 303, headers: { Location: "/admin" } });
  }

  const openRows = await env.DB.prepare(
    `SELECT w.*, u.email, u.phone, u.created_at AS user_created, u.status AS user_status
     FROM withdrawals w JOIN users u ON u.id=w.user_id
     WHERE w.status IN ('review','requested','pending','approved') ORDER BY w.created_at ASC LIMIT 100`
  ).all();
  const paidRows = await env.DB.prepare(
    `SELECT w.*, u.email FROM withdrawals w JOIN users u ON u.id=w.user_id
     WHERE w.status='paid' ORDER BY w.decided_at DESC LIMIT 10`
  ).all();
  // What the guards refused, so a refusal is a thing a person can see and act on, not a silent 429.
  const refused = await env.DB.prepare(
    `SELECT name, meta, created_at FROM events
     WHERE name IN ('signup_refused','referral_flagged','referral_skipped','credit_refused','withdraw_review','referral_held')
     ORDER BY id DESC LIMIT 30`
  ).all();
  // Flags are only a guard if somebody sees the shape of them. One referral from a shared address is
  // normal; twenty from the same address in a day is a business, and it is invisible one row at a
  // time. This groups the last seven days by network so the pattern is the first thing on the page.
  const netRows = await env.DB.prepare(
    `SELECT u.signup_ip AS ip, COUNT(*) AS n,
            SUM(CASE WHEN r.credited_at IS NULL THEN 1 ELSE 0 END) AS held
     FROM referrals r JOIN users u ON u.id=r.referee_id
     WHERE r.created_at >= ?
     GROUP BY u.signup_ip HAVING COUNT(*) >= 3 ORDER BY n DESC LIMIT 10`
  ).bind(new Date(Date.now() - 7 * 86400_000).toISOString()).all();

  const reviewList = (openRows.results || []).filter((w) => w.status === "review").map((w) => {
    const reasons = String(w.review_reason || "").split(",").filter(Boolean);
    return `
    <div class="card" style="margin-bottom:12px;border-inline-start:4px solid #B23A3A">
      <div class="row"><span>${w.full_name || "—"}<br><span class="muted" style="font-size:12px" dir="ltr">${w.email}</span></span><b>${egp(w.amount)} جنيه</b></div>
      <div class="row"><span>المرجع</span><b dir="ltr">${w.public_ref || "MK-" + String(w.id).padStart(6, "0")}</b></div>
      <div class="row"><span>السبب</span><b>${reasons.map((r) => reviewLabel(r, "ar") || r).join(" · ") || "—"}</b></div>
      <div class="row"><span>الطريقة</span><b>${methodLabel(w.method, "ar")}</b></div>
      <div class="row"><span>المحفظة</span><b dir="ltr">${w.wallet}</b></div>
      <div class="row"><span>إثبات علني</span><b>${w.proofs_opt_in ? "موافق" : "لأ"}</b></div>
      <div class="row"><span>الحساب من</span><b>${arDate(w.user_created)} · ${w.user_status || "active"}</b></div>
      <form method="post" action="/admin" style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap">
        <input type="hidden" name="id" value="${w.id}">
        <button name="action" value="approve" style="width:auto;padding:10px 14px">موافقة (مش دفع)</button>
      </form>
      <form method="post" action="/admin" style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">
        <input type="hidden" name="id" value="${w.id}">
        <input name="reason" placeholder="سبب الرفض" style="flex:1 1 130px">
        <button name="action" value="fail" style="width:auto;padding:10px 14px;background:#B23A3A">رفض</button>
      </form>
    </div>`;
  }).join("") || `<div class="card">مفيش طلبات مستنية مراجعة.</div>`;

  const approvedList = (openRows.results || []).filter((w) => w.status === "approved").map((w) => `
    <div class="card" style="margin-bottom:12px">
      <div class="row"><span>${w.full_name || "—"}<br><span class="muted" style="font-size:12px" dir="ltr">${w.email}</span></span><b>${egp(w.amount)} جنيه</b></div>
      <div class="row"><span>المرجع</span><b dir="ltr">${w.public_ref || "MK-" + String(w.id).padStart(6, "0")}</b></div>
      <div class="row"><span>المحفظة</span><b dir="ltr">${w.wallet}</b></div>
      <form method="post" action="/admin" style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap">
        <input type="hidden" name="id" value="${w.id}">
        <input name="paid_ref" placeholder="رقم عملية التحويل" style="flex:1 1 130px">
        <button name="action" value="pay" style="width:auto;padding:10px 14px">تم الدفع</button>
      </form>
      <form method="post" action="/admin" style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">
        <input type="hidden" name="id" value="${w.id}">
        <input name="reason" placeholder="سبب الفشل" style="flex:1 1 130px">
        <button name="action" value="fail" style="width:auto;padding:10px 14px;background:#B23A3A">فشل</button>
      </form>
    </div>`).join("") || `<div class="card">مفيش مدفوعات موافق عليها مستنية التحويل.</div>`;

  const plainList = (openRows.results || []).filter((w) => w.status === "requested" || w.status === "pending").map((w) => `
    <div class="card" style="margin-bottom:12px">
      <div class="row"><span>${w.full_name || "—"}<br><span class="muted" style="font-size:12px" dir="ltr">${w.email}</span></span><b>${egp(w.amount)} جنيه</b></div>
      <div class="row"><span>المرجع</span><b dir="ltr">${w.public_ref || "MK-" + String(w.id).padStart(6, "0")}</b></div>
      <div class="row"><span>المحفظة</span><b dir="ltr">${w.wallet}</b></div>
      <div class="row"><span>إثبات علني</span><b>${w.proofs_opt_in ? "موافق" : "لأ"}</b></div>
      <form method="post" action="/admin" style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap">
        <input type="hidden" name="id" value="${w.id}">
        <button name="action" value="approve" style="width:auto;padding:10px 14px">موافقة (مش دفع)</button>
      </form>
      <form method="post" action="/admin" style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">
        <input type="hidden" name="id" value="${w.id}">
        <input name="reason" placeholder="سبب الفشل" style="flex:1 1 130px">
        <button name="action" value="fail" style="width:auto;padding:10px 14px;background:#B23A3A">فشل</button>
      </form>
    </div>`).join("") || `<div class="card">مفيش طلبات مستنية تحويل.</div>`;

  const paidList = (paidRows.results || []).map((w) => `<div class="row">
      <span>${w.full_name || w.email}<br><span class="muted" style="font-size:12px">${arDate(w.decided_at || w.created_at)} · ${w.public_ref || ""}</span></span>
      <b>${egp(w.amount)} جنيه <span class="muted" dir="ltr" style="font-size:11px">${w.paid_ref || ""}</span></b></div>`).join("") || `<p class="muted">مفيش مدفوعات.</p>`;

  const refusedList = (refused.results || []).map((e) => {
    let meta = {};
    try { meta = JSON.parse(e.meta || "{}"); } catch (_) {}
    const bits = ["reason", "signal", "net_class", "cap", "on_device", "from_ip", "provider", "transaction_id"]
      .filter((k) => meta[k] !== undefined && meta[k] !== null)
      .map((k) => `${k}=${meta[k]}`).join(" · ");
    return `<div class="row"><span>${e.name}<br><span class="muted" style="font-size:11px" dir="ltr">${bits || "—"}</span></span>
      <span class="muted" style="font-size:11px">${arDate(e.created_at)}</span></div>`;
  }).join("") || `<p class="muted">مفيش رفض مسجل.</p>`;

  const netList = (netRows.results || []).map((r) => `<div class="row">
      <span dir="ltr">${r.ip || "—"}</span>
      <b>${r.n} إحالة · ${r.held} موقوفة</b></div>`).join("") || `<p class="muted">مفيش شبكة فيها ٣ إحالات أو أكتر في آخر ٧ أيام.</p>`;

  const counts = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM users WHERE COALESCE(status,'active')<>'qa') AS users,
            (SELECT COUNT(*) FROM users WHERE email_verified=1 AND COALESCE(status,'active')<>'qa') AS verified,
            (SELECT COUNT(*) FROM surveys) AS surveys,
            (SELECT COUNT(*) FROM withdrawals WHERE status IN ('review','requested','pending','approved')) AS pending,
            (SELECT COUNT(*) FROM withdrawals WHERE status='review') AS reviewing,
            (SELECT COALESCE(SUM(amount),0) FROM withdrawals WHERE status='paid') AS paid_sum,
            (SELECT COALESCE(SUM(delta),0) FROM ledger) AS outstanding`
  ).first();

  return html(shell("لوحة الإدارة · MintKash", `
    <div class="card" style="margin-bottom:16px">
      <div class="row"><span>حسابات</span><b>${counts.users}</b></div>
      <div class="row"><span>مؤكدة</span><b>${counts.verified}</b></div>
      <div class="row"><span>استبيانات مكتملة</span><b>${counts.surveys}</b></div>
      <div class="row"><span>مستنية مراجعة</span><b>${counts.reviewing}</b></div>
      <div class="row"><span>سحوبات مفتوحة</span><b>${counts.pending}</b></div>
      <div class="row"><span>إجمالي المدفوع</span><b>${egp(counts.paid_sum)} جنيه</b></div>
      <div class="row"><span>نقاط مفتوحة على المنصة</span><b>${num(pts(counts.outstanding))} نقطة (${egp(counts.outstanding)} جنيه)</b></div>
    </div>
    <h2 style="font-size:18px;margin:16px 0 10px">شبكات فيها إحالات (٧ أيام)</h2>
    <div class="card">${netList}</div>
    <h2 style="font-size:18px;margin:16px 0 10px">مراجعة السحب</h2>${reviewList}
    <h2 style="font-size:18px;margin:16px 0 10px">اتوافق عليه — مستني التحويل</h2>${approvedList}
    <h2 style="font-size:18px;margin:16px 0 10px">طلبات مستنية تحويل</h2>${plainList}
    <h2 style="font-size:18px;margin:16px 0 10px">آخر مدفوعات</h2>
    <div class="card">${paidList}</div>
    <h2 style="font-size:18px;margin:16px 0 10px">رفض مسجل (تسجيل / إحالة / إثبات)</h2>
    <div class="card">${refusedList}</div>`, "", "ar", { analytics: false }));
}


// ---------------------------------------------------------------- offers
const DEMO_OFFERS = [
  { id: 1, provider: "cpx", kind: "survey", title: "استبيان عن العادات الشرائية", minutes: 6, reward: 1200, demo: true },
  { id: 2, provider: "cpx", kind: "survey", title: "رأيك في خدمات المحمول", minutes: 9, reward: 1850, demo: true },
  { id: 3, provider: "offerwall", kind: "offer", title: "جرّب تطبيق ووصّل للمستوى 3", minutes: 20, reward: 4000, demo: true },
  { id: 4, provider: "offerwall", kind: "offer", title: "سجّل في خدمة توصيل", minutes: 4, reward: 900, demo: true },
];

async function loadOffers(env, filter) {
  await ensureSchema(env.DB);
  let rows = [];
  try {
    const q = await env.DB.prepare("SELECT * FROM offers WHERE active=1 ORDER BY reward DESC LIMIT 50").all();
    rows = q.results || [];
  } catch (_) { rows = []; }
  // العروض التجريبية اتشالت: أي عرض في القائمة لازم يكون له مزوّد حقيقي ودفع حقيقي.
  if (filter === "quick") rows = rows.filter((o) => Number(o.minutes) <= 5);
  if (filter === "top") rows = [...rows].sort((a, b) => b.reward - a.reward);
  return rows;
}

const KIND_LABEL = { survey: "استبيان", offer: "عرض", game: "لعبة" };
const KIND_LABEL_EN = { survey: "Survey", offer: "Offer", game: "Game" };
const PROVIDER_LABEL = { cpx: "CPX", offerwall: "شبكة عروض", demo: "تجريبي" };
const PROVIDER_LABEL_EN = { cpx: "CPX", offerwall: "Offer network", demo: "Demo" };
const MINUTES_FORM = { ar: { zero: "دقيقة", one: "دقيقة واحدة", two: "دقيقتين", few: "دقايق", many: "دقيقة" }, en: { one: "minute", many: "minutes" } };

function offerCard(o, lang = "ar") {
  const kind = (lang === "en" ? KIND_LABEL_EN : KIND_LABEL)[o.kind] || o.kind;
  const provider = (lang === "en" ? PROVIDER_LABEL_EN : PROVIDER_LABEL)[o.provider] || o.provider;
  const demo = o.demo ? ` <span class="demo">${L(lang, "تجريبي — مفيش فلوس", "Demo — no money")}</span>` : "";
  return `<a class="offer" href="/offer/${o.id}">
    <div class="offer-main">
      <div class="offer-title">${o.title}${demo}</div>
      <div class="offer-meta">${kind} · ${cnt(o.minutes, lang, MINUTES_FORM.ar, MINUTES_FORM.en)} · ${provider}</div>
    </div>
    <div class="offer-reward">${num(o.reward)}<span>${L(lang, "نقطة", "pts")}</span></div>
  </a>`;
}

function discoverPage(filter, offers, lang = "ar") {
  const has = (offers || []).length > 0;
  const chip = (key, label) => `<a class="chip ${filter === key ? "on" : ""}" href="/discover?f=${key}">${label}</a>`;
  // An empty wall is the true state, not a fault: the panel is still being reviewed on its side.
  // So the filters go away (a filter that filters nothing reads as broken), and the page offers the
  // two things a person can actually do today instead of ending in white space.
  const empty = `<div class="card empty-state">
    <div class="empty-ico" aria-hidden="true"><svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H16l4 4v10.5A1.5 1.5 0 0 1 18.5 20h-13A1.5 1.5 0 0 1 4 18.5z"/><path d="M8 10h6M8 13.5h8M8 17h4"/></svg></div>
    <p class="empty-title">${L(lang, "الاستبيانات بتفتح قريب", "The surveys open soon")}</p>
    <p class="muted">${L(lang,
      "شبكة الاستبيانات لسه في مرحلة المراجعة عندها، فمفيش استبيان حقيقي أعرّفه لك النهاردة. ومش هنحط عروض وهمية تملّي الفراغ. أول ما يفتح، الاستبيانات هتظهر هنا.",
      "The survey panel is still in its own review, so there is no real survey to offer you today, and this page will not be padded with fake ones. The moment it opens, surveys appear here.")}</p>
    <div class="empty-actions">
      <a class="chip on" href="/daily">${L(lang, "استلم مكافأة النهاردة", "Collect today's reward")}</a>
      <a class="chip" href="/invite">${L(lang, "ادعو صديق وخد نقاط", "Invite a friend, earn points")}</a>
    </div>
  </div>`;
  return shell(L(lang, "اكتشف · MintKash", "Surveys · MintKash"), `
  ${nav("discover", lang)}
  ${has
    ? `<div class="chips">${chip("all", L(lang, "الكل", "All"))}${chip("quick", L(lang, "سريع", "Quick"))}${chip("top", L(lang, "أعلى دفع", "Top paying"))}</div>
       <div class="list">${offers.map((o) => offerCard(o, lang)).join("")}</div>
       <p class="muted" style="margin-top:18px;font-size:14px;line-height:1.9">${L(lang,
         "المكافأة بتتضاف لرصيدك لما الشبكة تأكد إن العرض اكتمل. مفيش عرض بيضيف نقاط قبل التأكيد.",
         "A reward lands in your balance once the network confirms the offer was completed. Nothing pays before that confirmation.")}</p>`
    : empty}`, "", lang);
}

function offerPage(o, lang = "ar") {
  if (!o) return shell(L(lang, "العرض · MintKash", "Offer · MintKash"), `<div class="card">${L(lang, "العرض مش موجود.", "That offer is not here.")}</div>`, "", lang);
  const kind = (lang === "en" ? KIND_LABEL_EN : KIND_LABEL)[o.kind] || o.kind;
  const provider = (lang === "en" ? PROVIDER_LABEL_EN : PROVIDER_LABEL)[o.provider] || o.provider;
  return shell(L(lang, "العرض · MintKash", "Offer · MintKash"), `
  ${nav("discover", lang)}
  <div class="card">
    <div class="offer-title" style="font-size:19px">${o.title}${o.demo ? ` <span class="demo">${L(lang, "تجريبي — مفيش فلوس", "Demo — no money")}</span>` : ""}</div>
    <div class="offer-meta" style="margin-top:6px">${kind} · ${cnt(o.minutes, lang, MINUTES_FORM.ar, MINUTES_FORM.en)} · ${provider}</div>
    <div class="balance" style="margin-top:14px">${num(o.reward)}</div>
    <div class="muted" style="font-size:15px;margin-top:2px">${L(lang, "نقطة", "points")}</div>
    <h3 style="font-size:15px;margin:18px 0 6px">${L(lang, "إيه المطلوب منك", "What it asks of you")}</h3>
    <ul class="req">
      <li>${L(lang, "تكمّل لحد آخر سؤال من غير ما تسرع، الإجابات المتضاربة بترفض.", "Finish to the last question without rushing. Contradictory answers are rejected.")}</li>
      <li>${L(lang, "تستخدم بياناتك الحقيقية، مفيش حسابات مكررة.", "Use your real details. No duplicate accounts.")}</li>
      <li>${L(lang, "تخلّي الصفحة مفتوحة لحد ما تشوف رسالة الإكمال.", "Keep the page open until you see the completion message.")}</li>
    </ul>
    <div class="hint" style="margin-top:16px">${o.demo
      ? L(lang, "ده عرض تجريبي لعرض الشكل. مش هيتضاف لرصيدك ومش هيطلب منك أي بيانات.", "This is a demo of the layout. It adds nothing to your balance and asks for no details.")
      : L(lang, "المكافأة بتتحسب لما الشبكة تأكد الإكمال، وده بياخد من دقيقة لعشر دقايق عادةً.", "The reward is credited when the network confirms the completion, usually within a minute to ten.")}</div>
    <button disabled style="margin-top:16px">${L(lang, "العروض بتفتح قريب", "Offers open soon")}</button>
    <p class="muted" style="margin-top:8px;font-size:12.5px">${L(lang, "حائط الاستبيانات لسه مش متوصل. أول ما يتفتح، الزرار ده هيشتغل.", "The survey wall is not connected yet. This button starts working the day it opens.")}</p>
  </div>`, "", lang);
}

// ---------------------------------------------------------------- withdraw
const METHOD_LABEL = { vodafone: "فودافون كاش", instapay: "إنستاباي", fawry: "كاش من فوري" };
const STATUS_LABEL = { pending: "قيد المراجعة", approved: "اتوافق عليه", paid: "اتدفع", rejected: "مرفوض" };

function withdrawPage(stats, list, msg = "", ok = false, lang = "ar") {
  const available = stats.available || 0;
  const count = stats.withdrawals || 0;
  const min = count === 0 ? MIN_FIRST_WITHDRAW : MIN_NEXT_WITHDRAW;
  const fee = 0;                       // we absorb the InstaPay / Vodafone Cash fee
  const net = Math.max(0, available - fee);
  const open = stats.payoutsOpen;
  const canRequest = open && available >= min;
  const rows = (list || []).map((w) => {
    const ref = w.public_ref || (w.id ? `MK-${String(w.id).padStart(6, "0")}` : "");
    const why = w.status === "review"
      ? String(w.review_reason || "").split(",").filter(Boolean).map((r) => reviewLabel(r, lang)).filter(Boolean).join(" · ")
      : "";
    return `<div class="row">
      <span>${egp(w.amount)} ${L(lang, "جنيه", "EGP")} · ${methodLabel(w.method, lang)}
        <br><span class="muted" style="font-size:12px">${arDate(w.created_at, lang)}${ref ? ` · ${L(lang, "المرجع", "Ref")}: <span dir="ltr" style="white-space:nowrap">${ref}</span>` : ""}${w.paid_ref ? ` · ${L(lang, "رقم العملية", "Ref")}: <span dir="ltr" style="white-space:nowrap">${w.paid_ref}</span>` : ""}${w.status === "failed" && w.fail_reason ? ` · ${w.fail_reason}` : ""}${why ? `<br>${L(lang, "بنراجع:", "Reviewing:")} ${why}` : ""}</span></span>
      <span>${statusPill(w.status, lang)}</span></div>`;
  }).join("");
  return shell(L(lang, "السحب · MintKash", "Withdraw · MintKash"), `
  ${nav("withdraw", lang)}
  <div class="card">
    <div class="muted">${L(lang, "متاح للسحب", "Available to withdraw")}</div>
    <div class="balance">${num(pts(available))} <span style="font-size:18px;color:var(--muted)">${L(lang, "نقطة", "points")}</span></div>
    <div class="muted" style="font-size:15px">= ${egp(available)} ${L(lang, "جنيه", "EGP")}</div>
    <div class="row" style="margin-top:12px"><span>${L(lang, "الحد الأدنى لسحبتك", "Your minimum")}</span><b>${egp(min)} ${L(lang, "جنيه", "EGP")} <span class="muted">(${count === 0 ? L(lang, "أول سحبة", "first payout") : L(lang, "بعد أول سحبة", "after the first")})</span></b></div>
    <div class="row"><span>${L(lang, "العمولة على التحويل", "Transfer fee")}</span><b>${egp(fee)} ${L(lang, "جنيه", "EGP")} — ${L(lang, "على حسابنا", "we cover it")}</b></div>
    <div class="row"><span>${L(lang, "هيوصلك", "You receive")}</span><b id="mk-net">${egp(min)} ${L(lang, "جنيه", "EGP")}</b></div>
    <div class="row"><span>${L(lang, "سحبة واحدة كل", "One payout per")}</span><b>${L(lang, "24 ساعة", "24 hours")}</b></div>
    ${available < min ? `<p class="muted" style="margin-top:10px">${L(lang, `فاضل ${num(pts(min - available))} نقطة (${egp(min - available)} جنيه) وتقدر تطلب.`, `${num(pts(min - available))} points (${egp(min - available)} EGP) to go.`)}</p>` : ""}
  </div>

  ${rateStrip(lang)}

  ${msg ? `<div class="${ok ? "hint" : "err"}">${msg}</div>` : ""}
  ${open ? "" : `<div class="hint">${L(lang,
    "السحب مقفول دلوقتي. الشروط اللي فوق هي اللي هتتطبق أول ما يفتح، وهنعلن الافتتاح هنا وفي حسابك قبلها. النقاط اللي بتجمعها دلوقتي محفوظة ومش هتضيع.",
    "Withdrawals are closed right now. The terms above are exactly what will apply when they open, and we announce the opening here and in your account first. Points you collect now are kept safe.")}</div>`}

  <div class="card">
    <h3 style="font-size:15px;margin-bottom:8px">${L(lang, "طلب سحب جديد", "New payout request")}</h3>
    <form method="post" action="/api/withdraw">
      <label>${L(lang, "المبلغ بالجنيه", "Amount in EGP")}</label>
      <input name="amount" inputmode="decimal" required placeholder="${egp(min)}" ${canRequest ? "" : "disabled"}>
      <label>${L(lang, "الطريقة", "Method")}</label>
      <select name="method" ${canRequest ? "" : "disabled"}>
        <option value="instapay">${L(lang, "إنستاباي", "InstaPay")}</option>
        <option value="vodafone">${L(lang, "فودافون كاش", "Vodafone Cash")}</option>
      </select>
      <label>${L(lang, "رقم المحفظة أو عنوان إنستاباي", "Wallet number or InstaPay address")}</label>
      ${count === 0 ? `<p class="muted" style="font-size:12.5px;margin:-4px 0 8px">${L(lang,
        `أول سحبة بتتحوّل على رقم حسابك (${stats.phone}). بعد كده تقدر تستخدم محفظة تانية.`,
        `Your first payout goes to the number on your account (${stats.phone}). After that you can use another wallet.`)}</p>` : ""}
      <input name="wallet" required dir="ltr" placeholder="01xxxxxxxxx" autocomplete="off" ${canRequest ? "" : "disabled"}>
      <label>${L(lang, "الاسم بالكامل زي ما هو على الحساب", "Full name as registered on that account")}</label>
      <input name="full_name" required placeholder="${L(lang, "الاسم الثلاثي", "Full name")}" ${canRequest ? "" : "disabled"}>
      <label style="display:flex;gap:9px;align-items:flex-start;font-weight:600;margin-top:16px">
        <input type="checkbox" name="show_proof" value="1" style="width:20px;height:20px;flex:none;margin-top:2px;accent-color:var(--mint-deep)">
        <span class="muted" style="font-size:13px">${L(lang,
          "موافق إن سحبي يظهر في صفحة الإثباتات باسمي الأول وحرف من اسم العيلة، جنب المبلغ والتاريخ. من غير ما تعلّم هنا، السحب بيظهر من غير اسم خالص. مش بنعرض رقم محفظتك ولا إيميلك في الحالتين.",
          "I agree to show my payout on the proofs page with my first name and one initial, next to the amount and the date. Without ticking this, the payout appears with no name at all. Your wallet number and email are never shown either way.")}</span>
      </label>
      <button type="submit" ${canRequest ? "" : "disabled"}>${L(lang, "ابعت طلب السحب", "Send the payout request")}</button>
      <script>(function(){var i=document.querySelector('input[name=amount]'),o=document.getElementById('mk-net');
        if(!i||!o)return;var fee=${fee};
        function up(){var v=parseFloat(String(i.value).replace(',','.'));if(!isFinite(v)||v<=0)v=${min}/100;
          o.textContent=(v-fee/100).toFixed(2)+' ${L(lang, "جنيه", "EGP")}';}
        i.addEventListener('input',up);up();})();</script>
    </form>
    <p class="muted" style="margin-top:10px">${L(lang,
      "بنراجع أول سحبة لكل حساب يدويًا، وبعد كده بتبقى أسرع. بنحوّل على إنستاباي أو فودافون كاش بنفس الاسم اللي كتبته.",
      "The first payout on each account is reviewed by hand, then it gets faster. We transfer through InstaPay or Vodafone Cash under the name you enter.")}</p>
  </div>

  <div class="card">
    <h3 style="font-size:15px;margin-bottom:8px">${L(lang, "طلباتك", "Your requests")}</h3>
    ${rows || `<p class="muted">${L(lang, "مفيش طلبات سحب لسه.", "No payout requests yet.")}</p>`}
  </div>`, "", lang, { analytics: false });
}

// ---------------------------------------------------------------- screens 3-5
// سلّم المكافأة اليومية بالنقاط (points): بيزيد كل يوم لحد اليوم السابع وبعدها يثبت.
// القيمة دي نقاط مش مليم: مسار الاستلام بيدّي ptsToPiasters(streakReward(streak))، يعني بتتضرب في 3.
// ثابت ومكتوب للمستخدم قبل ما يستلم — مفيش عشوائية ومفيش سحب حظ
const STREAK_LADDER = [10, 12, 15, 20, 25, 30, 40];
const DAILY_BONUS = STREAK_LADDER[0];
function streakReward(streakDays) {
  const i = Math.min(Math.max(0, streakDays), STREAK_LADDER.length - 1);
  return STREAK_LADDER[i];
}
// How many days of simply showing up it takes to reach the first payout. Computed from the same
// ladder and game rules the app pays from, so the number on screen is the number the code enforces:
// no average, and no rounding in the user's favour.
function daysToFirstPayout({ games = false } = {}) {
  const target = pts(MIN_FIRST_WITHDRAW);          // points needed for the first payout
  const extra = games ? GAME_POINTS_PER_ROUND * GAME_ROUNDS_PER_DAY : 0;
  let points = 0, days = 0;
  while (points < target && days < 400) {
    points += streakReward(days) + extra;           // the reward for day `days + 1`
    days += 1;
  }
  return { days, points, piasters: ptsToPiasters(points) };
}

const REFERRAL_PCT = 5;

function dayKey(d = new Date()) { return d.toISOString().slice(0, 10); }

async function balanceData(env, userId) {
  const bal = await env.DB.prepare("SELECT COALESCE(SUM(delta),0) AS b FROM ledger WHERE user_id=?").bind(userId).first();
  const pend = await env.DB.prepare(`SELECT COALESCE(SUM(amount),0) AS p FROM withdrawals WHERE user_id=? AND status IN (${OPEN_STATUS_SQL})`).bind(userId).first();
  const paid = await env.DB.prepare("SELECT COALESCE(SUM(amount),0) AS p FROM withdrawals WHERE user_id=? AND status='paid'").bind(userId).first();
  const moves = await env.DB.prepare("SELECT delta,kind,created_at FROM ledger WHERE user_id=? ORDER BY id DESC LIMIT 12").bind(userId).all();
  const total = bal.b || 0;
  const pending = pend.p || 0;
  const openCount = await env.DB.prepare("SELECT COUNT(*) AS c FROM withdrawals WHERE user_id=? AND status='pending'").bind(userId).first();
  return { total, pending, paid: paid.p || 0, available: Math.max(0, total - pending), moves: moves.results || [], pendingAmount: pending, openRequests: openCount.c || 0 };
}

function balancePage(b, lang = "ar") {
  const kindLabel = (k) => ({
    survey: L(lang, "استبيان مكتمل", "Survey completed"),
    daily: L(lang, "مكافأة يومية", "Daily reward"),
    daily_bonus: L(lang, "مكافأة ستريك", "Streak bonus"),
    referral: L(lang, "مكافأة إحالة", "Referral reward"),
    game: L(lang, "نقاط لعبة", "Game points"),
    withdraw: L(lang, "سحب", "Payout"),
  }[k] || k);
  return shell(L(lang, "الرصيد · MintKash", "Balance · MintKash"), `
  ${nav("balance", lang)}
  <div class="card">
    <div class="muted">${L(lang, "متاح للسحب", "Available")}</div>
    <div class="balance">${num(pts(b.available))} <span style="font-size:18px;color:var(--muted)">${L(lang, "نقطة", "points")}</span></div>
    <div class="muted" style="font-size:15px">= ${egp(b.available)} ${L(lang, "جنيه", "EGP")}</div>
    ${(() => {
      // A big green button that cannot do the thing it names is the first thing a new account sees,
      // and every new account has zero. Below the minimum, the button becomes the truth instead:
      // how much is still missing, in points, from where they are right now.
      const minPiasters = (b.paid || 0) > 0 ? MIN_NEXT_WITHDRAW : MIN_FIRST_WITHDRAW;
      const short = minPiasters - b.available;
      if (short <= 0) {
        return `<a class="btn" href="/withdraw">${L(lang, "اسحب فلوسك", "Take your money out")}</a>`;
      }
      const shortPts = Math.ceil(short / PIASTERS_PER_POINT);
      const first = (b.paid || 0) === 0;
      return `<div class="short-goal">${first
        ? L(lang, `فاضل ${num(shortPts)} نقطة لأول سحب`, `${num(shortPts)} points to your first payout`)
        : L(lang, `فاضل ${num(shortPts)} نقطة للسحب الجاي`, `${num(shortPts)} points to your next payout`)}</div>`;
    })()}
    <div class="row" style="margin-top:12px"><span>${L(lang, "معلّق (طلب سحب قيد المراجعة)", "On hold (payout under review)")}</span><b>${num(pts(b.pendingAmount || 0))} ${L(lang, "نقطة", "pts")}</b></div>
    <div class="row"><span>${L(lang, "اتدفع لك قبل كده", "Paid to you so far")}</span><b>${egp(b.paid || 0)} ${L(lang, "جنيه", "EGP")}</b></div>
    <div class="row"><span>${L(lang, "إجمالي رصيدك", "Total balance")}</span><b>${both(b.total || 0, lang)}</b></div>
  </div>

  ${rateStrip(lang)}

  <div class="card">
    <h3 style="font-size:15px;margin-bottom:8px">${L(lang, "آخر الحركات", "Recent activity")}</h3>
    ${b.moves.length ? b.moves.map((m) => `<div class="row">
      <span>${kindLabel(m.kind)}<br><span class="muted" style="font-size:11.5px">${arDate(m.created_at, lang)}</span></span>
      <b style="color:${m.delta >= 0 ? "var(--mint-deep)" : "#B23A3A"}">${m.delta >= 0 ? "+" : "−"}${num(pts(Math.abs(m.delta)))} ${L(lang, "نقطة", "pts")}</b></div>`).join("")
      : `<p class="muted">${L(lang, "مفيش حركات لسه.", "Nothing here yet.")}</p>`}
  </div>`, "", lang);
}

async function dailyData(env, userId) {
  const today = cairoDay(0);
  const row = await env.DB.prepare("SELECT * FROM daily_claims WHERE user_id=? AND claim_day=?").bind(userId, today).first();
  const streakRows = await env.DB.prepare("SELECT claim_day FROM daily_claims WHERE user_id=? ORDER BY claim_day DESC LIMIT 60").bind(userId).all();
  const days = new Set((streakRows.results || []).map((r) => r.claim_day));
  // لو النهاردة مش مستلم، الستريك بيتحسب من إمبارح. لو إمبارح كمان فايت، يبقى صفر.
  const startOffset = row ? 0 : 1;
  let streak = 0;
  for (let i = startOffset; i < 60; i++) {
    const d = cairoDay(-i);
    if (days.has(d)) streak++; else break;
  }
  const surveys = await env.DB.prepare("SELECT COUNT(*) AS c FROM surveys WHERE user_id=? AND created_at >= ?").bind(userId, new Date(Date.now() - 86400000).toISOString()).first();
  const todayAmount = row ? row.amount : streakReward(streak);
  const tomorrowAmount = streakReward(row ? streak : streak);
  return { claimedToday: !!row, streak, surveysToday: surveys.c || 0, todayAmount, nextAmount: streakReward(streak), ladder: STREAK_LADDER };
}

function dailyPage(d, lang = "ar") {
  const tasks = [
    { label: L(lang, "افتح التطبيق النهاردة", "Open the app today"), done: d.claimedToday },
    { label: L(lang, "خلّص استبيان واحد", "Complete one survey"), done: d.surveysToday >= 1 },
    { label: L(lang, "خلّص 3 استبيانات", "Complete three surveys"), done: d.surveysToday >= 3 },
  ];
  const dayIndex = d.claimedToday ? d.streak : d.streak + 1;
  const steps = d.ladder.map((points, i) => {
    const dayNo = i + 1;
    const state = dayNo < dayIndex ? "on" : dayNo === dayIndex ? "now" : "";
    return `<div class="step ${state}"><span>${L(lang, `اليوم ${dayNo}`, `Day ${dayNo}`)}${dayNo === d.ladder.length ? L(lang, " (آخر درجة)", " (last step)") : ""}</span>
      <b>${num(points)} ${L(lang, "نقطة", "pts")} <span class="muted">(${egp(ptsToPiasters(points))} ${L(lang, "جنيه", "EGP")})</span></b></div>`;
  }).join("");
  return shell(L(lang, "اليومي · MintKash", "Daily · MintKash"), `
  ${nav("daily", lang)}
  <div class="card">
    <div class="muted">${L(lang, "ستريكك", "Your streak")}</div>
    <div class="balance">${daysInRow(d.streak, lang)}</div>
    <p class="muted" style="margin-top:6px">${L(lang, "كل يوم بتدخل فيه بتاخد مكافأة ثابتة، وبتكمّل الستريك. لو فوّت يوم، الستريك بيرجع من الأول.", "Every day you check in you get a fixed reward and the streak grows. Miss a day and the streak restarts.")}</p>
    ${d.claimedToday
      ? `<div class="hint" style="margin-top:14px">${L(lang, `استلمت ${num(d.todayAmount)} نقطة النهاردة. بكرة ${num(d.nextAmount)} نقطة لو دخلت واستلمت.`, `You collected ${num(d.todayAmount)} points today. ${num(d.nextAmount)} more tomorrow if you check in.`)}</div>`
      : `<form method="post" action="/api/daily"><button type="submit">${L(lang, `استلم ${num(d.nextAmount)} نقطة (${egp(ptsToPiasters(d.nextAmount))} جنيه)`, `Collect ${num(d.nextAmount)} points (${egp(ptsToPiasters(d.nextAmount))} EGP)`)}</button></form>`}
    <div class="row" style="margin-top:12px"><span>${L(lang, "مكافأة بكرة", "Tomorrow's reward")}</span><b>${both(ptsToPiasters(d.nextAmount), lang)}</b></div>
  </div>

  ${rateStrip(lang)}

  <div class="card">
    <h3 style="font-size:15px;margin-bottom:10px">${L(lang, "سلّم المكافأة", "The reward ladder")}</h3>
    <div class="steps">${steps}</div>
    <p class="muted" style="margin-top:10px;font-size:13px">${L(lang, "بعد اليوم السابع المكافأة بتفضل ثابتة كل يوم طول ما الستريك شغال. المكافآت ثابتة ومكتوبة هنا — مفيش عشوائية ومفيش سحب حظ.", "After day seven the reward stays fixed for as long as the streak runs. These rewards are fixed and published — no randomness, no lottery.")}</p>
  </div>

  <div class="card">
    <h3 style="font-size:15px;margin-bottom:10px">${L(lang, "مهام النهاردة", "Today")}</h3>
    ${tasks.map((t) => `<div class="row"><span>${t.label}</span><b>${t.done ? "✓" : L(lang, "لسه", "not yet")}</b></div>`).join("")}
    <a class="offer" href="/discover" style="margin-top:12px"><div><div class="offer-title">${L(lang, "روح للاستبيانات", "Go to the surveys")}</div></div><div class="offer-reward">→</div></a>
  </div>`, "", lang);
}

async function meData(env, userId) {
  const u = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(userId).first();
  const c = await env.DB.prepare("SELECT COUNT(*) AS c FROM surveys WHERE user_id=?").bind(userId).first();
  const refs = await env.DB.prepare("SELECT COUNT(*) AS c FROM users WHERE referred_by=?").bind(userId).first();
  const surveys = c.c || 0;
  const level = Math.floor(surveys / 5) + 1;
  const inLevel = surveys % 5;
  return { u, surveys, level, inLevel, refs: refs.c || 0, code: u.ref_code || ("MK" + String(userId).padStart(5, "0")) };
}

function mePage(m, lang = "ar") {
  const pct = Math.round((m.inLevel / 5) * 100);
  return shell(L(lang, "حسابي · MintKash", "My account · MintKash"), `
  ${nav("app", lang)}
  <div class="card">
    <div class="muted">${L(lang, "المستوى", "Level")}</div>
    <div class="balance">${m.level}</div>
    <div style="height:10px;background:#EEF3EF;border-radius:999px;margin:12px 0 6px;overflow:hidden">
      <div style="height:100%;width:${pct}%;background:linear-gradient(90deg,var(--mint),var(--mint-deep))"></div>
    </div>
    <p class="muted">${L(lang,
      `${m.inLevel} من 5 استبيانات للمستوى اللي بعده · إجمالي ${cnt(m.surveys, "ar", FORMS.survey.ar, FORMS.survey.en)}`,
      `${m.inLevel} of 5 surveys to the next level · ${cnt(m.surveys, "en", FORMS.survey.ar, FORMS.survey.en)} in total`)}</p>
  </div>
  <div class="card" style="margin-top:14px">
    <h3 style="font-size:15px;margin-bottom:8px">${L(lang, "الإحالة", "Referral")}</h3>
    <p class="muted">${L(lang, "كودك", "Your code")}: <b dir="ltr">${m.code}</b></p>
    <p class="muted" style="margin-top:6px">${L(lang,
      `بتاخد ${num(REFERRAL_POINTS)} نقطة لكل صديق بيكمّل أول استبيان بعد ما يسجّل بكودك، مفيش مكافأة تسجيل.`,
      `You earn ${num(REFERRAL_POINTS)} points for each friend who completes their first survey after signing up with your code. Signing up alone earns nothing.`)}</p>
    <div class="row" style="margin-top:10px"><span>${L(lang, "أصدقاء مسجلين", "Friends signed up")}</span><b>${m.refs}</b></div>
    <p class="muted" style="margin-top:10px;font-size:13px"><a href="/invite">${L(lang, "صفحة الإحالة", "The invite page")}</a> ${L(lang, "فيها الكود واللينك وكل التفاصيل.", "has your code, your link and the details.")}</p>
  </div>`, "", lang);
}

// ---------------------------------------------------------------- referral, points, proofs, survey wall
function invitePage(u, stats, lang = "ar") {
  const code = u.ref_code || "—";
  const link = `https://app.mintkash.com/r/${code}`;
  return shell(L(lang, "الإحالة · MintKash", "Invite · MintKash"), `
  ${nav("invite", lang)}
  <div class="card">
    <h2 style="font-size:19px;margin-bottom:6px">${L(lang, "ادعو صديق، وخدوا الاتنين نقاط", "Invite a friend, you both get points")}</h2>
    <p class="muted">${L(lang,
      `لما صاحبك يسجّل بكودك ويكمّل أول استبيان حقيقي، المكافأة بتبقى مستحقة لك ولكم ${num(REFERRAL_POINTS)} نقطة لكل واحد — وبتوصلك لما هو يقبض أول سحب. التسجيل لوحده مش بيدّي حاجة، والمكافأة مش بتتحول لنقاط قبل أول سحب ليه.`,
      `When your friend signs up with your code and completes their first real survey, the reward is earned: ${REFERRAL_POINTS} points each. It reaches your balance when they take their first payout. Signing up alone earns nothing.`)}</p>
    <label>${L(lang, "كودك", "Your code")}</label>
    <div class="copy"><input value="${code}" readonly dir="ltr" id="code">
      <button type="button" onclick="navigator.clipboard.writeText(document.getElementById('code').value);this.textContent='${L(lang, "تم", "Copied")}'">${L(lang, "انسخ", "Copy")}</button></div>
    <label>${L(lang, "لينك الدعوة", "Invite link")}</label>
    <div class="copy"><input value="${link}" readonly dir="ltr" id="link">
      <button type="button" onclick="navigator.clipboard.writeText(document.getElementById('link').value);this.textContent='${L(lang, "تم", "Copied")}'">${L(lang, "انسخ", "Copy")}</button></div>
    <div class="row" style="margin-top:16px"><span>${L(lang, "أصدقاء سجّلوا بكودك", "Friends who signed up")}</span><b>${cnt(stats.refs || 0, lang, FORMS.friend.ar, FORMS.friend.en)}</b></div>
    <div class="row"><span>${L(lang, "نقاط كسبتها من الإحالة", "Points earned from referrals")}</span><b style="color:var(--mint-deep)">${both(ptsToPiasters(stats.refPoints || 0), lang)}</b></div>
    <p class="muted" style="margin-top:10px;font-size:12.5px">${L(lang,
      `المكافأة بتتحسب مرة واحدة لكل صاحب، وبحد أقصى ${REFERRAL_MONTHLY_CAP} إحالة متحققة في الشهر. الحسابات المكررة بتترفض ومش بتاخد حاجة.`,
      `Paid once per friend, with a cap of ${REFERRAL_MONTHLY_CAP} verified referrals a month. Duplicate accounts are refused and earn nothing.`)}</p>
  </div>
  ${rateStrip(lang)}
  <div class="card">
    <h3 style="font-size:15px;margin-bottom:10px">${L(lang, "إزاي بتشتغل", "How it works")}</h3>
    <div class="steps">
      <div class="step"><span>1</span><span>${L(lang, "ابعت الكود أو اللينك لصاحبك.", "Send your code or link to a friend.")}</span></div>
      <div class="step"><span>2</span><span>${L(lang, "هو بيسجّل ويستلم كوده على الإيميل.", "They sign up and confirm their email.")}</span></div>
      <div class="step"><span>3</span><span>${L(lang, "لما يكمّل أول استبيان، المكافأة تبقى مستحقة. بتتحوّل لنقاط لما هو يقبض أول سحب.", "When their first survey is confirmed, the reward is earned. It becomes points when they take their first payout.")}</span></div>
    </div>
  </div>`, "", lang);
}

function pointsPage(lang = "ar") {
  const rows = [100, 250, 500, 1000, 2500, 5000].map((p) =>
    `<div class="row"><span>${num(p)} ${L(lang, "نقطة", "points")}</span><b>${egp(ptsToPiasters(p))} ${L(lang, "جنيه", "EGP")}</b></div>`).join("");
  return shell(L(lang, "النقاط والجنيه · MintKash", "Points and pounds · MintKash"), `
  <div class="card">
    <h2 style="font-size:20px">${L(lang, "النقطة بكام؟", "What is a point worth?")}</h2>
    <p class="muted">${L(lang,
      "1000 نقطة = 30 جنيه. يعني النقطة الواحدة = 3 قروش بالظبط، ومفيش أي تقريب مخفي في الحساب.",
      "1000 points = 30 EGP. One point is exactly 3 piasters, and there is no hidden rounding in the maths.")}</p>
    <div class="balance" style="margin-top:12px">1000 <span style="font-size:16px;color:var(--muted)">${L(lang, "نقطة", "points")}</span></div>
    <div class="muted" style="font-size:15px">= 30.00 ${L(lang, "جنيه", "EGP")}</div>
  </div>
  <div class="card">
    <h3 style="font-size:15px;margin-bottom:8px">${L(lang, "بالاتجاهين", "Both directions")}</h3>
    <div class="row"><span>${L(lang, "100 نقطة", "100 points")}</span><b>3.00 ${L(lang, "جنيه", "EGP")}</b></div>
    <div class="row"><span>3.00 ${L(lang, "جنيه", "EGP")}</span><b>${L(lang, "100 نقطة", "100 points")}</b></div>
    <div class="row"><span>${L(lang, "جنيه واحد", "One pound")}</span><b>${L(lang, "33.33 نقطة", "33.33 points")}</b></div>
    <div class="row"><span>${L(lang, "نقطة واحدة", "One point")}</span><b>${L(lang, "3 قروش", "0.03 EGP")}</b></div>
    <p class="muted" style="margin-top:10px;font-size:12.5px">${L(lang,
      "الرصيد بيتخزن بالقروش كأرقام صحيحة، فمجموع نقاطك بيتحوّل لجنيهات من غير أي كسر بيتوه.",
      "The balance is stored in piasters as whole numbers, so your points convert to pounds with nothing lost.")}</p>
  </div>
  <div class="card">
    <h3 style="font-size:15px;margin-bottom:8px">${L(lang, "جدول سريع", "Quick table")}</h3>
    ${rows}
  </div>
  <div class="card">
    <h3 style="font-size:15px;margin-bottom:8px">${L(lang, "منين بتجيب نقاط؟", "Where points come from")}</h3>
    <div class="row"><span>${L(lang, "استبيان مكتمل", "A completed survey")}</span><b>${L(lang, "حسب الاستبيان، بتشوفه قبل ما تبدأ", "Per survey, shown before you start")}</b></div>
    <div class="row"><span>${L(lang, "مكافأة يومية", "Daily check-in")}</span><b>${L(lang, "من 10 لـ 40 نقطة حسب الستريك", "10 to 40 points by streak")}</b></div>
    <div class="row"><span>${L(lang, "مكافأة إحالة", "Referral reward")}</span><b>${num(REFERRAL_POINTS)} ${L(lang, "نقطة لكل واحد", "pts each")}</b></div>
    <div class="row"><span>${L(lang, "ألعاب", "Games")}</span><b>${L(lang, "نقطة للجولة، 3 جولات في اليوم", "1 point a round, 3 rounds a day")}</b></div>
  </div>`, "", lang);
}

// What a payout shows on the public proofs page. Anonymous by default: a name appears only where
// the account holder ticked the consent box on their own withdrawal request, and never in full.
function proofDisplay(fullName, optIn) {
  if (!optIn) return null;
  const parts = String(fullName || "").trim().split(/\s+/).filter(Boolean);
  return parts.length ? `${parts[0]}${parts[1] ? " " + parts[1][0] + "." : ""}` : null;
}

async function proofsData(env) {
  const rows = await env.DB.prepare(
    `SELECT w.amount, w.method, w.created_at, w.decided_at, w.full_name,
            COALESCE(w.proofs_opt_in,0) AS opt_in
       FROM withdrawals w JOIN users u ON u.id=w.user_id
      WHERE w.status='paid' AND COALESCE(u.status,'active')!='qa'
      ORDER BY w.decided_at DESC LIMIT 60`
  ).all();
  const list = (rows.results || []).map((r) => ({ ...r, display: proofDisplay(r.full_name, r.opt_in) }));
  const totals = list.reduce((a, r) => ({ count: a.count + 1, sum: a.sum + r.amount }), { count: 0, sum: 0 });
  return { list, totals };
}

function proofsPage(list, totals, lang = "ar") {
  return shell(L(lang, "إثباتات الدفع · MintKash", "Payout proofs · MintKash"), `
  <h1 style="font-size:24px;margin-bottom:8px">${L(lang, "سحوبات اتدفعت فعلًا", "Payouts that really happened")}</h1>
  <p class="muted" style="margin-bottom:16px">${L(lang,
    "كل سطر هنا سحبة حقيقية اتحوّلت لصاحبها على إنستاباي أو فودافون كاش. الصفحة بتتعلّم لوحدها أول ما الدفع بيتم.",
    "Every line here is a real payout that reached its owner through InstaPay or Vodafone Cash. The page fills by itself as payouts are made.")}</p>
  <div class="card">
    <div class="row"><span>${L(lang, "سحوبات مدفوعة", "Paid payouts")}</span><b>${cnt(totals.count, lang, FORMS.payout.ar, FORMS.payout.en)}</b></div>
    <div class="row"><span>${L(lang, "إجمالي اللي اتحوّل", "Total transferred")}</span><b>${egp(totals.sum)} ${L(lang, "جنيه", "EGP")}</b></div>
  </div>
  <div class="card">
    ${list.length ? list.map((r) => `<div class="proof">
      <div><div class="who">${r.display || L(lang, "مستخدم", "User")}</div>
      <div class="muted" style="font-size:12.5px">${arDate(r.decided_at || r.created_at, lang)} · ${methodLabel(r.method, lang)}</div></div>
      <div class="amt">${egp(r.amount)} ${L(lang, "جنيه", "EGP")}</div></div>`).join("")
      : `<div style="text-align:center;padding:22px 8px">
        <div style="margin-bottom:8px"><svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="#0A8A5F" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 3h14v18l-2.5-1.7L14 21l-2-1.6L10 21l-2.5-1.7L5 21z"/><path d="M9 8h6M9 12h6"/></svg></div>
        <p style="font-weight:800;margin-bottom:6px">${L(lang, "مفيش سحوبات مدفوعة لسه", "No payouts yet")}</p>
        <p class="muted">${L(lang,
          "مش هنحط أسماء أو أرقام وهمية عشان الصفحة تبان مليانة. أول ما ندفع لحد فعلًا، سحبته هتظهر هنا.",
          "We will not pad this page with invented names or numbers. The first real payout appears here when it happens.")}</p></div>`}
  </div>
  <p class="muted" style="font-size:12.5px">${L(lang,
    "السحوبات بتظهر من غير أسماء: المبلغ والتاريخ بس. الاسم الأول وحرف واحد من اسم العيلة بيظهروا في حالة واحدة — إن صاحب السحبة يكون علّم بنفسه على الموافقة وقت ما طلب السحب. مفيش موافقة، مفيش اسم.",
    "Payouts appear with no names: the amount and the date only. A first name and one initial appear in one case - the account holder ticked the consent box themselves when they asked for that payout. No consent, no name.")}</p>`, "", lang);
}

function offersWallPage(stats, lang = "ar") {
  return shell(L(lang, "الاستبيانات · MintKash", "Surveys · MintKash"), `
  ${nav("discover", lang)}
  <div class="card">
    <h2 style="font-size:19px">${L(lang, "استبيانات من شركات أبحاث", "Surveys from research panels")}</h2>
    <p class="muted">${L(lang,
      "بتجاوب أسئلة قصيرة، وكل استبيان بيدفع نقاط بتظهر في رصيدك. المكافأة بتتكتب قبل ما تبدأ، وبتتأكد لما الشبكة تأكد الإكمال.",
      "You answer short questions and each completed survey pays points into your balance. The reward is shown before you start and lands when the panel confirms the completion.")}</p>
    ${stats.wallOpen
      ? `<a href="/offers/wall"><button type="button">${L(lang, "افتح الاستبيانات", "Open the surveys")}</button></a>`
      : `<div class="hint" style="margin-top:12px">${L(lang,
          "الحائط لسه بيتجهز. بنربط شبكة الاستبيانات، وأول ما يفتح هتلاقيه هنا. في الوقت ده تقدر تستلم مكافأتك اليومية وتلعب وتدعو أصحابك.",
          "The wall is still being wired up. As soon as it opens you will find it here. Until then you can collect your daily reward, play, and invite friends.")}</div>
        <p style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap">
          <a href="/daily" style="flex:1 1 130px"><button type="button">${L(lang, "استلم مكافأة النهاردة", "Claim today's reward")}</button></a>
          <a href="/play" style="flex:1 1 130px"><button type="button">${L(lang, "العب لعبة", "Play a game")}</button></a>
        </p>`}
  </div>
  ${rateStrip(lang)}
  <div class="card">
    <h3 style="font-size:15px;margin-bottom:8px">${L(lang, "قبل ما تبدأ", "Before you start")}</h3>
    <ul class="req">
      <li>${L(lang, "جاوب بجدية وببياناتك الحقيقية. الإجابات المتضاربة بترفض ومش بتاخد نقاط.", "Answer honestly with your real details. Contradictory answers are rejected and earn nothing.")}</li>
      <li>${L(lang, "خلّي الصفحة مفتوحة لحد ما تشوف رسالة الإكمال.", "Keep the page open until you see the completion message.")}</li>
      <li>${L(lang, "النقاط بتوصل عادةً في خلال دقايق، وساعات بتاخد لحد ساعة.", "Points usually arrive within minutes, sometimes up to an hour.")}</li>
    </ul>
  </div>`, "", lang);
}

// Closed test: the public wall stays dark, and named accounts get through. No open window.
const TR_TEST_EMAILS = ["paselabdallah4@gmail.com"];
function wallAllowed(env, user) {
  if (env.SURVEY_WALL_OPEN === "1") return true;
  if (!user) return false;
  const list = TR_TEST_EMAILS.concat(String(env.TR_TEST_USERS || "").split(","))
    .map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  return list.includes(String(user.email || "").toLowerCase()) || list.includes(String(user.id));
}

async function wallPage(env, userId, lang = "ar", request = null) {
  const transactionId = crypto.randomUUID();
  // The network the person is actually on is recorded here, at the moment they open the wall. The
  // completion callback arrives from the provider's servers, so its address says nothing about the
  // person; this row is the only honest place to ask "was this a phone line or a rented machine?".
  const net = netFacts(request);
  await env.DB.prepare("INSERT INTO tr_sessions(transaction_id,user_id,created_at,ip,asn,country,net_class) VALUES(?,?,?,?,?,?,?)")
    .bind(transactionId, userId, nowIso(), net.ip || null, net.asn, net.country, net.cls).run();
  const entry = await trEntryUrl(env, userId, transactionId);
  // A bare document: no app shell, no max-width column, nothing that can squeeze the wall.
  return new Response(`<!DOCTYPE html>
<html lang="${lang}" dir="${dirOf(lang)}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${L(lang, "الاستبيانات · MintKash", "Surveys · MintKash")}</title>
<style>
  html,body{margin:0;padding:0;height:100%;background:#fff;overflow:hidden}
  iframe{position:fixed;inset:0;width:100%;height:100%;border:0;display:block}
  .back{position:fixed;top:10px;inset-inline-start:10px;z-index:5;background:#fff;border:1px solid #E3E8E4;
        border-radius:999px;padding:7px 14px;font:800 13px 'Cairo',system-ui,sans-serif;color:#0A8A5F;text-decoration:none;
        box-shadow:0 2px 8px rgba(11,31,26,.12)}
</style></head>
<body>
<a class="back" href="/offers">${L(lang, "رجوع", "Back")}</a>
<iframe src="${entry}" title="TheoremReach" dir="ltr" allow="clipboard-write"></iframe>
</body></html>`, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

// TheoremReach signs the full entry URL with HMAC-SHA1 of the secret key, base64url encoded.
async function trEntryUrl(env, userId, transactionId) {
  const params = new URLSearchParams();
  params.set("api_key", env.TR_API_KEY || "");
  params.set("user_id", String(userId));
  params.set("transaction_id", transactionId);
  params.set("currency_name_plural", "points");
  params.set("currency_name_singular", "point");
  params.set("exchange_rate", "1000");
  params.set("external_id", String(userId));
  params.set("partner_id", String(env.TR_PARTNER_ID || "26329"));
  const unsigned = `https://theoremreach.com/respondent_entry/direct?${params.toString()}`;
  return `${unsigned}&hash=${await hmacB64Raw("SHA-1", env.TR_SECRET_KEY || "", unsigned)}`;
}

async function hmacB64Raw(alg, secret, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: alg }, false, ["sign"]);
  const buf = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return btoa(String.fromCharCode(...new Uint8Array(buf)));
}

// The same HMAC-SHA1, written out in any of the three usual ways. Every variant still needs the secret.
async function trVerifyHash(env, fullUrl) {
  const secret = env.TR_SECRET_KEY || "";
  if (!secret) return { ok: false, variant: "no_secret" };
  const at = fullUrl.indexOf("&hash=");
  const unsigned = at >= 0 ? fullUrl.slice(0, at) : fullUrl;
  const given = at >= 0 ? fullUrl.slice(at + 6).split("&")[0] : "";
  if (!given) return { ok: false, variant: "no_hash" };
  const raw = await hmacB64Raw("SHA-1", secret, unsigned);
  const candidates = {
    hmac_sha1_b64url: raw.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
    hmac_sha1_b64: raw,
    hmac_sha1_hex: await hmacHex("SHA-1", secret, unsigned),
  };
  const wanted = given.replace(/=+$/, "");
  for (const [variant, value] of Object.entries(candidates)) {
    if (value.replace(/=+$/, "") === wanted) return { ok: true, variant };
  }
  return { ok: false, variant: "mismatch" };
}

async function hmacHex(alg, secret, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: alg }, false, ["sign"]);
  const buf = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------- network facts
// ASNs are the network fact Cloudflare gives us for free, and they answer one question: is this
// request from a phone or a home line, or from a rented machine? The lists live here, in one place.
// Egypt's mobile operators and the national fixed-line ISP are named separately so a real Egyptian
// user is never caught by a hosting range that happens to be large. The country list is not used to
// refuse anyone: an Egyptian user travelling is still a real user.
const NETWORK = {
  egyptCarrier: new Set([8452, 24863, 36935, 36992, 5536, 15475]),
  datacenter: new Set([16509, 15169, 8075, 14061, 16276, 24940, 63949, 20473, 51167, 31898, 60068, 62240, 174, 209, 3257]),
  vpn: new Set([9009, 212238, 136787, 42962, 206092, 397373]),
};

function netFacts(request) {
  const cf = (request && request.cf) || {};
  const asn = Number(cf.asn || 0) || null;
  const org = String(cf.asOrganization || "").slice(0, 120) || null;
  const country = String(cf.country || "").slice(0, 2) || null;
  const ip = (request.headers.get("CF-Connecting-IP") || "").slice(0, 64);
  let cls = "unknown";
  if (asn && NETWORK.egyptCarrier.has(asn)) cls = "egypt_carrier";
  else if (asn && NETWORK.vpn.has(asn)) cls = "vpn";
  else if (asn && NETWORK.datacenter.has(asn)) cls = "datacenter";
  return { asn, org, country, ip, cls };
}

/** Would this class of network be refused for earning, when the block is turned on? */
function networkBlocked(env, cls) {
  const lim = limits(env);
  return !!(lim.network.block && lim.network.blockClasses.includes(String(cls || "")));
}

// ---------------------------------------------------------------- the one door money comes in
// Every completion is credited here and nowhere else. The caller has to bring a proof: which
// provider, which transaction id, and how the request was authenticated. No proof, no points — and
// the refusal is written down, because an unexplained credit is a payout nobody can justify later.
async function creditSurvey(env, userId, proof) {
  const provider = String((proof && proof.provider) || "").trim();
  const transactionId = String((proof && proof.transactionId) || "").trim();
  const method = String((proof && proof.method) || "").trim();
  const points = Number((proof && proof.points) || 0);
  // Money is piasters everywhere in this file, so a provider that already speaks piasters (CPX sends
  // amount_local) hands them over as they are. A provider that speaks points is converted once, here.
  const givenPiasters = Number(proof && proof.piasters);
  const piasters = Number.isFinite(givenPiasters) && givenPiasters > 0 ? Math.round(givenPiasters) : ptsToPiasters(points);
  const refuse = async (reason, extra) => {
    await logEvent(env, userId || null, "credit_refused", {
      provider: provider || null, transaction_id: transactionId || null, method: method || null,
      points: points || null, piasters: piasters || null, reason, ...(extra || {}),
    });
    return { credited: false, refused: true, reason };
  };
  if (!provider || !transactionId || !method) return refuse("no_proof");
  if (!Number.isFinite(piasters) || piasters <= 0) return refuse("no_points");
  // A banned account does not earn. Silently crediting it would look like the ban was handled.
  const who = await env.DB.prepare("SELECT status FROM users WHERE id=?").bind(userId).first();
  if (!who) return refuse("no_account");
  if (String(who.status || "active") === "banned") {
    await logEvent(env, userId, "credit_blocked", { provider, transaction_id: transactionId, points, reason: "banned" });
    return { credited: false, duplicate: false, blocked: true, reason: "banned" };
  }
  const dupe = await env.DB.prepare("SELECT id FROM surveys WHERE provider_tx=?").bind(transactionId).first();
  if (dupe) return { credited: false, duplicate: true };
  await env.DB.batch([
    env.DB.prepare("INSERT INTO surveys(user_id,provider,provider_tx,amount,created_at) VALUES(?,?,?,?,?)")
      .bind(userId, provider, transactionId, piasters, nowIso()),
    env.DB.prepare("INSERT INTO ledger(user_id,delta,kind,ref,created_at) VALUES(?,?,?,?,?)")
      .bind(userId, piasters, "survey", transactionId, nowIso()),
  ]);
  await logEvent(env, userId, "survey_credited", { provider, points, piasters, transactionId, method });
  await creditReferralIfFirst(env, userId);
  return { credited: true, duplicate: false, points, piasters };
}

// The referral pays out on the invitee's first confirmed survey, never on signup.
async function creditReferralIfFirst(env, refereeId) {
  try {
    const u = await env.DB.prepare("SELECT id, referred_by FROM users WHERE id=?").bind(refereeId).first();
    if (!u || !u.referred_by) return;
    const already = await env.DB.prepare("SELECT id FROM referrals WHERE referee_id=?").bind(refereeId).first();
    if (already) return;
    const since = new Date(Date.now() - 30 * 86400_000).toISOString();
    const recent = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM referrals WHERE referrer_id=? AND created_at >= ? AND amount > 0"
    ).bind(u.referred_by, since).first();
    if ((recent.c || 0) >= REFERRAL_MONTHLY_CAP) return;
    // A flag nobody counts is not a guard. Twenty referrals from one network in a day is past any
    // household, and each of them looks ordinary on its own. The bonus is held (no money, no row
    // that can be paid), the row is kept so it stays visible, and the panel groups the networks.
    const lim = limits(env);
    const referee = await env.DB.prepare("SELECT signup_ip FROM users WHERE id=?").bind(refereeId).first();
    const netIp = referee && referee.signup_ip ? referee.signup_ip : null;
    if (netIp) {
      const dayAgo = new Date(Date.now() - 86400_000).toISOString();
      const fromNet = await env.DB.prepare(
        "SELECT COUNT(*) AS c FROM referrals r JOIN users u2 ON u2.id=r.referee_id WHERE u2.signup_ip=? AND r.created_at >= ? AND r.amount > 0"
      ).bind(netIp, dayAgo).first();
      if ((fromNet && fromNet.c ? fromNet.c : 0) >= lim.referral.perNetworkPerDay) {
        await env.DB.prepare(
          "INSERT OR IGNORE INTO referrals(referrer_id,referee_id,created_at,credited_at,amount) VALUES(?,?,?,NULL,0)"
        ).bind(u.referred_by, refereeId, nowIso()).run();
        await logEvent(env, refereeId, "referral_held", {
          referrer: u.referred_by, network: netIp, from_network: fromNet.c, cap: lim.referral.perNetworkPerDay,
        });
        return;
      }
    }
    // Earned here, paid later. The bonus becomes money when the invitee takes their own first payout:
    // until then nobody has proved they are a person with a wallet, and a farm of invented numbers
    // costs nothing to build. The row is written now (credited_at NULL) so it is visible and capped;
    // payReferralsForReferee turns it into two ledger rows on the day the invitee is paid.
    await env.DB.prepare(
      "INSERT OR IGNORE INTO referrals(referrer_id,referee_id,created_at,credited_at,amount) VALUES(?,?,?,NULL,?)"
    ).bind(u.referred_by, refereeId, nowIso(), ptsToPiasters(REFERRAL_POINTS)).run();
    await logEvent(env, refereeId, "referral_earned", { referrer: u.referred_by, amount: ptsToPiasters(REFERRAL_POINTS) });
    await notify(env, u.referred_by, {
      kind: "account",
      title: "مكافأة إحالة بقت مستحقة",
      body: `صاحبك كمّل أول استبيان. مكافأتك (${REFERRAL_POINTS} نقطة) بتوصل لما هو يقبض أول سحب.`,
      href: "/invite",
    });
  } catch (err) {
    await logEvent(env, refereeId, "referral_error", { error: String((err && err.message) || err) });
  }
}

// The invitee has just been paid for the first time. That is the moment the referral becomes money:
// one real person with one real wallet has been proved, and the bonus stops being a promise.
async function payReferralsForReferee(env, refereeId) {
  try {
    const rows = await env.DB.prepare(
      "SELECT * FROM referrals WHERE referee_id=? AND credited_at IS NULL AND amount > 0"
    ).bind(refereeId).all();
    for (const r of (rows.results || [])) {
      const amount = Number(r.amount || 0);
      if (!amount) continue;
      const now = nowIso();
      // The update is the lock: only the caller that flips credited_at from NULL writes the ledger,
      // so two admin clicks in the same second cannot pay a referral twice.
      const flip = await env.DB.prepare(
        "UPDATE referrals SET credited_at=? WHERE id=? AND credited_at IS NULL"
      ).bind(now, r.id).run();
      if (!flip.meta || flip.meta.changes !== 1) continue;
      await env.DB.batch([
        env.DB.prepare("INSERT INTO ledger(user_id,delta,kind,ref,created_at) VALUES(?,?,?,?,?)")
          .bind(r.referrer_id, amount, "referral", `ref:${refereeId}`, now),
        env.DB.prepare("INSERT INTO ledger(user_id,delta,kind,ref,created_at) VALUES(?,?,?,?,?)")
          .bind(refereeId, amount, "referral", `refby:${r.referrer_id}`, now),
      ]);
      await logEvent(env, refereeId, "referral_paid", { referrer: r.referrer_id, amount });
      await notify(env, r.referrer_id, {
        kind: "account", title: "مكافأة إحالة وصلت",
        body: `صاحبك قبض أول سحب: +${REFERRAL_POINTS} نقطة لك.`, href: "/invite",
      });
      await notify(env, refereeId, {
        kind: "account", title: "مكافأة الإحالة وصلت",
        body: `+${REFERRAL_POINTS} نقطة من الإحالة، بعد أول سحب ليك.`, href: "/invite",
      });
    }
  } catch (err) {
    await logEvent(env, refereeId, "referral_pay_error", { error: String((err && err.message) || err) });
  }
}

// ---------------------------------------------------------------- health
// One request answers: what version is deployed, which commit, can we reach the database,
// and when did we last see a TheoremReach callback. Everything else in the reliability layer
// checks this first.
async function handleHealth(env) {
  const started = Date.now();
  // A monitor that asks every thirty minutes is fine; five monitors asking in the same minute is
  // five reads of the same answer. One minute of memory per isolate costs nothing and keeps the
  // health check from being part of the load it is measuring.
  // The key carries the resolved limits as well as the commit, so a test environment with different
  // ceilings can never be answered from another environment's memory.
  const memoKey = `${env.CF_PAGES_COMMIT_SHA || ""}|${JSON.stringify(limits(env))}`;
  const memo = globalThis.__mkHealthMemo;
  if (memo && memo.key === memoKey && Date.now() - memo.at < 60_000) {
    return json(memo.body, memo.status, { "cache-control": "no-store" });
  }
  const out = {
    ok: false,
    service: "mintkash-app",
    schema: SCHEMA_VERSION,
    commit: env.CF_PAGES_COMMIT_SHA || null,
    branch: env.CF_PAGES_BRANCH || null,
    url: env.CF_PAGES_URL || null,
    time: nowIso(),
    db: { ok: false, ms: null },
  };
  try {
    // Health is often the first request a fresh database ever sees, so it creates the schema before
    // reading it. Without this it answered 503 "no such table: events" on a brand-new database and
    // looked like an outage that was really an empty table list.
    await ensureSchema(env.DB);
    await env.DB.prepare("SELECT 1 AS x").first();
    out.db.ok = true;
    out.db.ms = Date.now() - started;
    const ev = await env.DB.prepare("SELECT MAX(created_at) AS t FROM events WHERE name='tr_postback'").first();
    const cr = await env.DB.prepare("SELECT MAX(created_at) AS t FROM surveys").first();
    // Two user counts, both named so nobody has to guess: `users` is real people (qa accounts are
    // excluded), `usersAll` is every row. On 22 December the deploy lane read 3 and this endpoint
    // read 1 and both were right - the difference was two qa accounts - but two numbers with one
    // name is how a correct system starts looking broken.
    const c = await env.DB.prepare(
      "SELECT (SELECT COUNT(*) FROM users WHERE COALESCE(status,'active')<>'qa') AS users, " +
      "(SELECT COUNT(*) FROM users) AS usersAll, " +
      "(SELECT COUNT(*) FROM users WHERE COALESCE(status,'active')='qa') AS qaUsers, " +
      "(SELECT COUNT(*) FROM surveys) AS surveys, " +
      "(SELECT COUNT(*) FROM withdrawals WHERE status IN ('requested','pending')) AS openPayouts"
    ).first();
    out.lastPostbackAt = (ev && ev.t) || null;
    out.lastCreditAt = (cr && cr.t) || null;
    out.counts = {
      users: c.users || 0, usersAll: c.usersAll || 0, qaUsers: c.qaUsers || 0,
      surveys: c.surveys || 0, openPayouts: c.openPayouts || 0,
    };
    try {
      const since = new Date(Date.now() - 24 * 3600_000).toISOString();
      const r = await env.DB.prepare(
        // GLOB, not LIKE: LIKE is case-insensitive in SQLite, so the planner cannot use the
        // (name, created_at) index and every health call scanned the whole index instead — 486 rows
        // a call on production for a 24-hour tally of a few hundred rows. GLOB on lowercase names is
        // case-sensitive, so it becomes a range search on the same index and reads only what matches.
        "SELECT name, COUNT(*) AS c FROM events WHERE name GLOB 'tr_postback*' AND created_at >= ? GROUP BY name"
      ).bind(since).all();
      const tally = {};
      for (const row of (r.results || [])) {
        const key = row.name === "tr_postback_raw" ? "received" : row.name.replace("tr_postback_", "");
        tally[key] = row.c;
      }
      out.tr24h = tally;
    } catch (_) {}
    // The ceilings and the other limits, so a test can prove the guards against the numbers the code
    // actually reads instead of against numbers typed into the test.
    const lim = limits(env);
    out.trCaps = {
      maxPoints: lim.surveys.maxPointsPerPostback,
      dailyPoints: lim.surveys.maxPointsPerDay,
      hourlyCount: lim.surveys.maxPerHour,
    };
    out.limits = lim;
    // Refusals in the last 24 hours, one index seek each. A ceiling that closes on a real person is
    // invisible unless something counts it, and the watcher cannot read D1: this is how the first
    // refusal becomes a line in the report instead of a complaint nobody hears.
    try {
      const since = new Date(Date.now() - 24 * 3600_000).toISOString();
      const refusals = {};
      for (const name of ["signup_refused", "code_refused", "withdraw_refused", "credit_refused", "referral_held"]) {
        const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM events WHERE name=? AND created_at >= ?")
          .bind(name, since).first();
        refusals[name] = (row && row.c) || 0;
      }
      out.refusals24h = refusals;
    } catch (_) {}

    // The network picture, so turning the block on is a decision with numbers behind it: how many
    // wall sessions came from a hosting or VPN network in the last seven days, and how many of those
    // would have been refused.
    try {
      const since = new Date(Date.now() - 7 * 86400_000).toISOString();
      const r = await env.DB.prepare(
        "SELECT COALESCE(net_class,'unknown') AS cls, COUNT(*) AS c FROM tr_sessions WHERE created_at >= ? GROUP BY cls"
      ).bind(since).all();
      const byClass = {};
      let total = 0;
      for (const row of (r.results || [])) { byClass[row.cls] = row.c; total += row.c; }
      const wouldBlock = lim.network.blockClasses.reduce((n, c) => n + (byClass[c] || 0), 0);
      out.network = { windowDays: 7, sessions: total, byClass, wouldBlock, block: lim.network.block };
    } catch (_) {}
    out.ok = true;
  } catch (err) {
    out.db.error = String((err && err.message) || err);
  }
  const status = out.ok ? 200 : 503;
  globalThis.__mkHealthMemo = { at: Date.now(), key: memoKey, body: out, status };
  return json(out, status, { "cache-control": "no-store" });
}

// ---------------------------------------------------------------- TheoremReach events (reversals, bans)
// Contract (docs.theoremreach.com -> Publisher Management API -> Webhooks): POST with
// ?enc_salt=<event id>&hash=<hmac of the full url up to &hash=>, body {data:{event_type, user_id,
// reversed_transactions:[{transaction_id, amount_in_dollars, amount_in_currency}], ban_reason, at}}.
// They retry for about a week, so enc_salt is the idempotency key.
async function handleTrEvents(env, request, url) {
  await ensureSchema(env.DB);
  const check = await trVerifyHash(env, url.toString());
  const salt = (url.searchParams.get("enc_salt") || "").trim();
  let body = {};
  try { body = await request.json(); } catch (_) { body = {}; }
  const data = (body && body.data) || body || {};
  const kind = String(data.event_type || "").toLowerCase();
  await logEvent(env, Number(data.user_id) || null, "tr_event", {
    hash_ok: check.ok, variant: check.variant, enc_salt: salt || null, event_type: kind || null,
  });
  if (!check.ok) return json({ ok: false, error: "bad_hash", variant: check.variant }, 403);
  if (!salt) return json({ ok: false, error: "missing_enc_salt" }, 400);
  const dupe = await env.DB.prepare("SELECT enc_salt FROM tr_events WHERE enc_salt=?").bind(salt).first();
  if (dupe) return json({ ok: true, duplicate: true });
  await env.DB.prepare("INSERT OR IGNORE INTO tr_events(enc_salt,kind,user_id,payload,created_at) VALUES(?,?,?,?,?)")
    .bind(salt, kind || "unknown", Number(data.user_id) || null, JSON.stringify(body).slice(0, 4000), nowIso()).run();

  if (kind === "reversal") {
    const list = Array.isArray(data.reversed_transactions) ? data.reversed_transactions : [];
    const done = [];
    for (const tx of list) {
      const tid = String((tx && tx.transaction_id) || "").trim();
      if (!tid) continue;
      done.push(await clawbackTransaction(env, tid, data));
    }
    await logEvent(env, Number(data.user_id) || null, "tr_reversal", { enc_salt: salt, transactions: done.length });
    return json({ ok: true, handled: "reversal", transactions: done });
  }
  if (kind === "ban") {
    const uid = Number(data.user_id) || 0;
    if (uid) {
      await env.DB.prepare("UPDATE users SET status='banned' WHERE id=?").bind(uid).run();
      await logEvent(env, uid, "tr_ban", { enc_salt: salt, reason: data.ban_reason || null });
    }
    return json({ ok: true, handled: "ban", user: uid || null });
  }
  return json({ ok: true, ignored: kind || "unknown_event" });
}

// Take a reversed completion back off the balance. The balance never goes below zero: if the user has
// already spent the points we claw what is there, record the shortfall, and flag the account, so the
// ledger always explains what happened.
async function clawbackTransaction(env, transactionId, data) {
  const s = await env.DB.prepare("SELECT * FROM surveys WHERE provider_tx=?").bind(transactionId).first();
  if (!s) {
    await env.DB.prepare("INSERT INTO tr_orphans(transaction_id,reward,partner_id,payload,reason,created_at) VALUES(?,?,?,?,?,?)")
      .bind("reversal:" + transactionId, 0, null, JSON.stringify(data).slice(0, 500), "reversal_unknown_transaction", nowIso()).run();
    await logEvent(env, null, "reversal_unknown_tx", { transaction_id: transactionId });
    return { transaction_id: transactionId, status: "unknown_transaction" };
  }
  const already = await env.DB.prepare("SELECT id FROM reversals WHERE provider_tx=?").bind(transactionId).first();
  if (already) return { transaction_id: transactionId, status: "already_reversed" };

  const bal = await env.DB.prepare("SELECT COALESCE(SUM(delta),0) AS b FROM ledger WHERE user_id=?").bind(s.user_id).first();
  const have = Number((bal && bal.b) || 0);
  const want = Number(s.amount || 0);
  const take = Math.min(want, Math.max(0, have));
  const shortfall = want - take;
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO reversals(provider_tx,user_id,amount,clawed,shortfall,created_at) VALUES(?,?,?,?,?,?)")
      .bind(transactionId, s.user_id, want, take, shortfall, nowIso()),
    env.DB.prepare("INSERT INTO ledger(user_id,delta,kind,ref,created_at) VALUES(?,?,?,?,?)")
      .bind(s.user_id, -take, "reversal", transactionId, nowIso()),
  ]);
  if (shortfall > 0) await env.DB.prepare("UPDATE users SET status='flagged' WHERE id=?").bind(s.user_id).run();
  await logEvent(env, s.user_id, "reversal_clawed", { transaction_id: transactionId, amount: want, clawed: take, shortfall });
  await notify(env, s.user_id, {
    kind: "account",
    title: "تعديل نقاط استبيان",
    body: shortfall > 0
      ? `شبكة الاستبيانات رجّعت استبيان اتلغى: -${pts(take)} نقطة. الباقي (${pts(shortfall)} نقطة) كان اتصرف، وحسابك محتاج مراجعة.`
      : `شبكة الاستبيانات رجّعت استبيان اتلغى: -${pts(take)} نقطة.`,
    href: "/balance",
  });
  return { transaction_id: transactionId, status: "reversed", clawed: take, shortfall };
}

async function handleTrPostback(env, request, url) {
  // The schema first: this handler writes a row before it decides anything, and on a database that
  // has never been used the tables did not exist yet. A callback in a shape we did not expect then
  // answered 500 "no such table: tr_orphans" - an outage caused by a field being missing.
  await ensureSchema(env.DB);
  const q = url.searchParams;
  const transactionId = (q.get("transaction_id") || "").trim();
  const reward = Number(q.get("reward") || 0);
  const partnerId = (q.get("partner_id") || "").trim();
  const isDebug = q.get("debug") === "true";
  const at = nowIso();

  // The raw call is recorded before any decision, because this row is the only thing that can
  // answer "I finished a survey and got nothing" a week later.
  await logEvent(env, null, "tr_postback_raw", {
    at,
    method: request.method,
    url: url.toString().slice(0, 1200),
    query: Object.fromEntries([...q.entries()].map(([k, v]) => [k, String(v).slice(0, 200)])),
    ua: (request.headers.get("User-Agent") || "").slice(0, 200),
    ip: request.headers.get("CF-Connecting-IP") || null,
    country: request.headers.get("CF-IPCountry") || null,
  });
  // Every call ends in exactly one of these, so a day with traffic and no credits is countable.
  const decide = (decision, extra) =>
    logEvent(env, null, "tr_postback_" + decision,
      Object.assign({ at, transaction_id: transactionId || null, reward, partner_id: partnerId || null }, extra || {}));

  const check = await trVerifyHash(env, url.toString());
  try {
    console.log("tr_postback " + JSON.stringify({
      ua: request.headers.get("User-Agent") || "", ip: request.headers.get("CF-Connecting-IP") || "",
      tx: transactionId, reward, hash_ok: check.ok, variant: check.variant, debug: isDebug,
    }));
  } catch (_) {}

  if (!env.TR_SECRET_KEY) {
    await decide("rejected", { reason: "not_configured" });
    return json({ ok: false, error: "not_configured" }, 503);
  }
  if (!check.ok) {
    await decide("rejected", { reason: "bad_hash", variant: check.variant });
    return json({ ok: false, error: "bad_hash", variant: check.variant }, 403);
  }
  // An optional second lock: when the network publishes the addresses it calls from, only those
  // addresses may credit. Empty means "not configured", not "allow everyone and pretend".
  const allowedIps = String(env.TR_ALLOWED_IPS || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (allowedIps.length) {
    const from = String(request.headers.get("CF-Connecting-IP") || "").trim();
    if (!allowedIps.includes(from)) {
      await decide("rejected", { reason: "ip_not_allowed", from: from || null });
      return json({ ok: false, error: "ip_not_allowed" }, 403);
    }
  }
  // A debug call is TheoremReach's own test traffic. It must never credit, and it must not be filed
  // as "handled" either: the whole point of counting refusals is that a week with debug traffic and
  // no credits reads as refusals, not as silence.
  if (isDebug) {
    await decide("rejected", { reason: "debug" });
    return json({ ok: true, status: "rejected", reason: "debug" });
  }
  if (!transactionId) {
    // No id means we cannot credit or dedupe it, but it must not vanish: record it so
    // reconciliation counts it.
    await env.DB.prepare("INSERT INTO tr_orphans(transaction_id,reward,partner_id,payload,reason,created_at) VALUES(NULL,?,?,?,?,?)")
      .bind(reward, partnerId || null, url.toString().slice(0, 500), "missing_transaction_id", nowIso()).run();
    await decide("rejected", { reason: "missing_transaction_id" });
    return json({ ok: false, error: "missing_transaction_id" }, 400);
  }
  if (partnerId && String(partnerId) !== String(env.TR_PARTNER_ID || "26329")) {
    await decide("rejected", { reason: "bad_partner" });
    return json({ ok: false, error: "bad_partner" }, 403);
  }
  if (!Number.isFinite(reward) || reward <= 0) {
    await decide("zero");
    return json({ ok: true, ignored: "no_reward" });
  }

  // A signed call this large is a bug at the network or a leaked key, not a survey. Park it for a
  // human and never credit it. The per-postback ceiling is the largest single survey the product
  // advertises (6,000 points = 180 EGP): a cap below what we promise would refuse a real user's real
  // completion and blame them for it. The anti-abuse work is the signature check and the per-user
  // ceilings, not this number. Every ceiling rejects rather than clamps, because a clamped credit is
  // a number nobody can explain afterwards. All four numbers come from limits().
  const lim = limits(env);
  const maxPoints = lim.surveys.maxPointsPerPostback;
  if (Number.isFinite(maxPoints) && maxPoints > 0 && reward > maxPoints) {
    await env.DB.prepare("INSERT INTO tr_orphans(transaction_id,reward,partner_id,payload,reason,created_at) VALUES(?,?,?,?,?,?)")
      .bind(transactionId, reward, partnerId || null, url.toString().slice(0, 500), "over_cap", nowIso()).run();
    await decide("over_cap", { cap: maxPoints });
    return json({ ok: true, status: "over_cap", points: reward, cap: maxPoints });
  }

  await ensureSchema(env.DB);
  const session = await env.DB.prepare("SELECT * FROM tr_sessions WHERE transaction_id=?").bind(transactionId).first();
  // A valid TheoremReach signature is proof the completion happened. A missing wall session is our
  // bookkeeping problem, so credit anyway and flag the row for reconciliation instead of dropping it.
  let creditUser = session ? session.user_id : null;
  const unmatched = !creditUser;
  if (!creditUser) {
    const claimed = Number(q.get("user_id") || q.get("external_id") || 0);
    if (claimed) {
      const u = await env.DB.prepare("SELECT id FROM users WHERE id=?").bind(claimed).first();
      if (u) creditUser = u.id;
    }
  }
  if (!creditUser) {
    // Nobody to credit: keep the transaction so a human can place it, never a bare 200.
    await env.DB.prepare("INSERT INTO tr_orphans(transaction_id,reward,partner_id,payload,created_at) VALUES(?,?,?,?,?)")
      .bind(transactionId, reward, partnerId || null, url.toString().slice(0, 500), nowIso()).run();
    await decide("orphan");
    return json({ ok: true, status: "orphan_queued", points: reward });
  }

  // Per-user ceilings: completions per hour, points per hour, points per day. Reject and log, never
  // clamp. A person who genuinely answers this many surveys in an hour is a person to look at, not a
  // person to silently pay less than they earned.
  const hourAgo = new Date(Date.now() - 3600_000).toISOString();
  const dayAgo = new Date(Date.now() - 24 * 3600_000).toISOString();
  const hourRow = await env.DB.prepare(
    "SELECT COUNT(*) AS c FROM surveys WHERE user_id=? AND created_at >= ?"
  ).bind(creditUser, hourAgo).first();
  const dayRow = await env.DB.prepare(
    "SELECT COALESCE(SUM(amount),0) AS s FROM surveys WHERE user_id=? AND created_at >= ?"
  ).bind(creditUser, dayAgo).first();
  const perHour = Number((hourRow && hourRow.c) || 0);
  const pointsToday = Math.round(Number((dayRow && dayRow.s) || 0) / PIASTERS_PER_POINT);
  const park = async (reason, extra) => {
    await env.DB.prepare("INSERT INTO tr_orphans(transaction_id,reward,partner_id,payload,reason,created_at) VALUES(?,?,?,?,?,?)")
      .bind(transactionId, reward, partnerId || null, url.toString().slice(0, 500), reason, nowIso()).run();
    await decide(reason, { user_id: creditUser, ...(extra || {}) });
  };
  if (perHour >= lim.surveys.maxPerHour) {
    await park("over_hourly_count", { per_hour: perHour, cap: lim.surveys.maxPerHour });
    return json({ ok: true, status: "over_hourly_count", points: reward, cap: lim.surveys.maxPerHour });
  }
  if (pointsToday + reward > lim.surveys.maxPointsPerDay) {
    await park("over_daily_cap", { points_today: pointsToday, cap: lim.surveys.maxPointsPerDay });
    return json({ ok: true, status: "over_daily_cap", points: reward, cap: lim.surveys.maxPointsPerDay });
  }

  // The network the person actually answered from, recorded when they opened the wall. A completion
  // callback always arrives from the provider's own servers, so the callback's address says nothing
  // about the person; this row does. Blocking is off unless NETWORK_BLOCK=1, and every refusal is
  // parked with its class so the effect can be counted before anyone turns it on.
  const sessionNet = session ? String(session.net_class || "unknown") : "unknown";
  if (session && networkBlocked(env, sessionNet)) {
    await park("network_blocked", { net_class: sessionNet, asn: session.asn || null });
    return json({ ok: true, status: "network_blocked", points: reward, net_class: sessionNet });
  }

  try { console.log("tr_credit " + JSON.stringify({ uid: creditUser, tx: transactionId, reward, unmatched })); } catch (_) {}
  let result;
  try {
    result = await creditSurvey(env, creditUser, {
      provider: "theoremreach", transactionId, points: reward, method: "hmac_sha1:" + check.variant,
    });
  } catch (err) {
    // Two identical calls landing together: the UNIQUE index stopped the second credit, so answer
    // the way a retry expects instead of a 500.
    if (/UNIQUE/i.test(String((err && err.message) || err))) {
      await decide("duplicate", { race: true });
      return json({ ok: true, status: "duplicate", points: reward });
    }
    await decide("error", { detail: String((err && err.message) || err).slice(0, 200) });
    throw err;
  }
  if (result.credited) {
    if (session) await env.DB.prepare("UPDATE tr_sessions SET credited_at=? WHERE transaction_id=?").bind(nowIso(), transactionId).run();
    if (unmatched) await logEvent(env, creditUser, "credit_without_session", { transaction_id: transactionId, reward });
    await decide("credited", { user_id: creditUser, unmatched });
    await notify(env, creditUser, { kind: "survey", title: "نقاط الاستبيان وصلت", body: `+${reward} نقطة في رصيدك.`, href: "/balance" });
  } else {
    await decide(result.blocked ? "blocked" : "duplicate", { user_id: creditUser });
  }
  return json({ ok: true, status: result.blocked ? "blocked" : (result.duplicate ? "duplicate" : "credited"), points: reward, unmatched });
}

// ---------------------------------------------------------------- JSON API (v1)
// نفس الجلسة ونفس قاعدة البيانات — الواجهة الجديدة (Capacitor) بتستخدم دي.
async function apiUser(env, request) {
  const userId = await readSession(env, request);
  if (!userId) return null;
  return userId;
}

async function apiHandler(env, request, url, path) {
  const userId = await apiUser(env, request);
  if (!userId) return json({ error: "unauthorized" }, 401);
  await ensureSchema(env.DB);

  if (path === "/api/v1/me") {
    const u = await env.DB.prepare("SELECT id,email,phone,email_verified,created_at FROM users WHERE id=?").bind(userId).first();
    if (!u) return json({ error: "unauthorized" }, 401);
    const m = await meData(env, userId);
    return json({
      user: { id: u.id, email: u.email, phone: u.phone, verified: !!u.email_verified, created_at: u.created_at },
      level: m.level, inLevel: m.inLevel, surveys: m.surveys, referrals: m.refs, refCode: m.code,
      payoutsOpen: payoutsOpen(env),
    });
  }

  if (path === "/api/v1/balance") {
    const b = await balanceData(env, userId);
    return json({
      available: b.available, pending: b.pending, paid: b.paid, total: b.total,
      moves: b.moves.map((m) => ({ delta: m.delta, kind: m.kind, at: m.created_at })),
    });
  }

  if (path === "/api/v1/daily") {
    const d = await dailyData(env, userId);
    const t = await tasksData(env, userId);
    return json({ streak: d.streak, claimedToday: d.claimedToday, todayAmount: d.todayAmount, nextAmount: d.nextAmount, ladder: STREAK_LADDER, tasks: t, day: cairoDay(0) });
  }

  if (path === "/api/v1/daily/claim" && request.method === "POST") {
    const today = cairoDay(0);
    const exists = await env.DB.prepare("SELECT id FROM daily_claims WHERE user_id=? AND claim_day=?").bind(userId, today).first();
    if (exists) return json({ ok: true, already: true, amount: exists.amount || 0 });
    const before = await dailyData(env, userId);
    const amount = streakReward(before.streak);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO daily_claims(user_id,claim_day,amount,created_at) VALUES(?,?,?,?)").bind(userId, today, amount, nowIso()),
      env.DB.prepare("INSERT INTO ledger(user_id,delta,kind,ref,created_at) VALUES(?,?,?,?,?)").bind(userId, ptsToPiasters(amount), "daily", today, nowIso()),
    ]);
    const dayNo = before.streak + 1;
    await notify(env, userId, {
      kind: "daily",
      title: "استلمت مكافأة النهاردة",
      body: `اليوم ${dayNo} في الستريك. بكرة في مكافأة تانية لو دخلت واستلمت.`,
      titleEn: "Today's reward is in",
      bodyEn: `Day ${dayNo} of your streak. There is another reward tomorrow if you check in and collect.`,
      href: "/daily",
    });
    await logEvent(env, userId, "daily_claim", { amount, dayNo });
    return json({ ok: true, amount, dayNo, streak: dayNo });
  }

  if (path === "/api/v1/offers") {
    const filter = url.searchParams.get("f") || "all";
    const offers = await loadOffers(env, filter);
    return json({ offers: offers.map((o) => ({ id: o.id, title: o.title, kind: o.kind, minutes: o.minutes, reward: o.reward, provider: o.provider, demo: !!o.demo })) });
  }

  if (path === "/api/v1/withdrawals") {
    const rows = await env.DB.prepare("SELECT id,amount,method,status,created_at,paid_ref,public_ref,review_reason FROM withdrawals WHERE user_id=? ORDER BY id DESC LIMIT 20").bind(userId).all();
    const stats = await userStats(env, userId);
    return json({ payoutsOpen: payoutsOpen(env), min: (stats.withdrawals || 0) === 0 ? MIN_FIRST_WITHDRAW : MIN_NEXT_WITHDRAW, monthlyCap: MONTHLY_CAP_PIASTERS, requests: rows.results || [], pending: stats.pending });
  }

  if (path === "/api/v1/notifications") {
    const rows = await env.DB.prepare("SELECT id,kind,title,body,href,read_at,created_at FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 40").bind(userId).all();
    const readLang = langOf(request, url);
    const list = (rows.results || []).map((n) => ({ ...n, title: notifText(n.title, readLang), body: notifText(n.body, readLang) }));
    return json({ notifications: list, unread: await unreadCount(env, userId) });
  }

  return json({ error: "not_found" }, 404);
}

// ---------------------------------------------------------------- router
export default {
  async fetch(request, env, ctx) {
    try {
      if (!env.DB) return json({ error: "db_not_bound" }, 503);
      const res = await handle(request, env, ctx);
      // API errors are what the watcher counts, so record them here. TheoremReach paths log their own
      // richer event and are excluded so nothing is counted twice.
      if (res && res.status >= 400) {
        const p = new URL(request.url).pathname;
        const apiError = p.startsWith("/api/") && !p.startsWith("/api/theoremreach/");
        // A 5xx on any path is recorded, not just API paths: a page that answers 500 is a person
        // looking at a broken site, and until now it left no trace at all unless it was thrown.
        if (apiError || res.status >= 500) {
          ctx.waitUntil(logEvent(env, null, "http_error", { path: p, status: res.status, method: request.method }));
        }
      }
      return res;
    } catch (err) {
      const detail = String((err && err.message) || err);
      const p = new URL(request.url).pathname;
      ctx.waitUntil(logEvent(env, null, "server_error", { path: p, detail: detail.slice(0, 300) }));
      return json({ error: "server_error", detail }, 500);
    }
  },
};

async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  const lang = langOf(request, url);

  // provider callbacks: public, hash-verified, no session, JSON only
  if (path === "/api/health") return handleHealth(env);
  if (path === "/api/theoremreach/postback") return handleTrPostback(env, request, url);
  if (path === "/api/theoremreach/events" && request.method === "POST") return handleTrEvents(env, request, url);
  if (path === "/api/cpx/postback") return handleCpxPostback(env, request, url);

  if (path === "/api/signup" && request.method === "POST") return handleSignup(env, request, lang);
  if (path === "/api/verify" && request.method === "POST") return handleVerify(env, request, lang);
  if (path.startsWith("/api/v1/")) return apiHandler(env, request, url, path);

  if (path === "/api/game/start" && request.method === "POST") {
    const userId = await readSession(env, request);
    if (!userId) return json({ error: "unauthorized" }, 401);
    await ensureSchema(env.DB);
    const c = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM game_sessions WHERE user_id=? AND substr(created_at,1,10)=?"
    ).bind(userId, dayKey()).first();
    if ((c && c.c) >= GAME_STARTS_PER_DAY) return json({ error: "too_many_rounds" }, 429);
    return json(await gameToken(env, userId, url.searchParams.get("game") || "motaharrak"));
  }

  if (path === "/api/game/finish" && request.method === "POST") {
    const userId = await readSession(env, request);
    if (!userId) return json({ error: "unauthorized" }, 401);
    return handleGameFinish(env, request, userId);
  }

  if (path === "/play") {
    const userId = await sessionUser(env, request);
    if (!userId) return new Response(null, { status: 303, headers: { Location: "/signup" } });
    await ensureSchema(env.DB);
    await logEvent(env, userId, "view", { path: "/play" });
    return html(playPage(env, await gameStats(env, userId), lang));
  }

  if (path === "/ad") {
    const userId = await sessionUser(env, request);
    if (!userId) return new Response(null, { status: 303, headers: { Location: "/signup" } });
    return html(adInterstitialPage(env, url.searchParams.get("to") || "/play"));
  }

  const gameSlug = path.startsWith("/game/") ? path.slice(6).replace(/\/+$/, "") : "";
  if (gameSlug && gameSlug.indexOf(".") === -1) {
    const slug = gameSlug;
    if (!GAMES[slug] || !GAMES[slug].ready) return new Response(null, { status: 303, headers: { Location: "/play" } });
    // an English reader who follows an old link to a game with no English inside lands on /play
    if (langOf(request, url) === "en" && !GAMES[slug].en) return new Response(null, { status: 303, headers: { Location: "/play" } });
    const userId = await sessionUser(env, request);
    if (!userId) return new Response(null, { status: 303, headers: { Location: "/signup" } });
    await ensureSchema(env.DB);
    const token = await gameToken(env, userId, slug);
    const assetUrl = new URL("/game/" + slug + ".html", url.origin);
    const res = await env.ASSETS.fetch(new Request(assetUrl.toString(), { headers: { accept: "text/html" } }));
    if (!res.ok) return new Response("اللعبة مش متاحة دلوقتي", { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } });
    let body = await res.text();
    const boot = gameBoot(env, token, slug, lang);
    body = body.indexOf("</head>") >= 0 ? body.replace("</head>", boot + "</head>") : boot + body;
    return new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }

  if (path === "/api/logout" && request.method === "POST") {
    return new Response(null, { status: 303, headers: { Location: "/", "Set-Cookie": cookieSet("mk_s", "", 0) } });
  }

  if (path === "/app") {
    const userId = await readSession(env, request);
    if (!userId) return new Response(null, { status: 303, headers: { Location: "/signup" } });
    await ensureSchema(env.DB);
    const u = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(userId).first();
    if (!u) return new Response(null, { status: 303, headers: { Location: "/signup" } });
    await env.DB.prepare("UPDATE users SET last_seen_at=? WHERE id=?").bind(nowIso(), userId).run();
    await logEvent(env, userId, "view", { path: "/app" });
    if (ctx) ctx.waitUntil(maybeDailyPush(env));
    const stats = await userStats(env, userId);
    const dd = await dailyData(env, userId);
    const ws = await env.DB.prepare("SELECT * FROM withdrawals WHERE user_id=? ORDER BY id DESC LIMIT 10").bind(userId).all();
    const tk = await tasksData(env, userId);
    return html(dashboardPage(u, stats, ws.results || [], dd, env, tk, lang));
  }

  if (path === "/api/withdraw" && request.method === "POST") {
    const userId = await readSession(env, request);
    if (!userId) return json({ error: "unauthorized" }, 401);
    return handleWithdraw(env, request, userId, lang);
  }

  if (path === "/withdraw") {
    const userId = await readSession(env, request);
    if (!userId) return new Response(null, { status: 303, headers: { Location: "/signup" } });
    await ensureSchema(env.DB);
    const stats = await userStats(env, userId);
    const me = await env.DB.prepare("SELECT phone FROM users WHERE id=?").bind(userId).first();
    const bal = await balanceData(env, userId);
    const list = await env.DB.prepare("SELECT * FROM withdrawals WHERE user_id=? ORDER BY id DESC LIMIT 10").bind(userId).all();
    const merged = {
      available: stats.available || 0,
      withdrawals: stats.withdrawals || 0,
      payoutsOpen: payoutsOpen(env),
      phone: (me && me.phone) || "",
    };
    const msg = url.searchParams.get("ok")
      ? L(lang, "طلبك اتسجل وهو قيد المراجعة. هتلاقيه في قائمة طلباتك تحت، وهنبلغك أول ما حالته تتغير.", "Your request is in and under review. It is listed below, and you will hear from us when the status changes.")
      : (url.searchParams.get("err") || "");
    return html(withdrawPage(merged, list.results || [], msg, !!url.searchParams.get("ok"), lang));
  }

  if (path === "/invite") {
    const userId = await readSession(env, request);
    if (!userId) return new Response(null, { status: 303, headers: { Location: "/signup" } });
    await ensureSchema(env.DB);
    let u = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(userId).first();
    if (!u) return new Response(null, { status: 303, headers: { Location: "/signup" } });
    if (!u.ref_code) {
      const code = await uniqueRefCode(env);
      try { await env.DB.prepare("UPDATE users SET ref_code=? WHERE id=?").bind(code, userId).run(); } catch (_) {}
      u = { ...u, ref_code: code };
    }
    return html(invitePage(u, await userStats(env, userId), lang));
  }

  if (path === "/points") return html(pointsPage(lang));

  if (path === "/offers" || path === "/offers/wall") {
    const userId = await readSession(env, request);
    if (!userId) return new Response(null, { status: 303, headers: { Location: "/signup" } });
    await ensureSchema(env.DB);
    const wallUser = await env.DB.prepare("SELECT id,email FROM users WHERE id=?").bind(userId).first();
    const allowed = wallAllowed(env, wallUser);
    if (path === "/offers/wall") {
      if (!allowed) return new Response(null, { status: 303, headers: { Location: "/offers" } });
      return await wallPage(env, userId, lang, request);   // returns a full Response of its own
    }
    return html(offersWallPage(Object.assign({}, await userStats(env, userId), { wallOpen: allowed }), lang));
  }

  if (path === "/proofs") {
    await ensureSchema(env.DB);
    const { list, totals } = await proofsData(env);
    return html(proofsPage(list, totals, lang));
  }

  if (path.startsWith("/r/")) {
    const code = decodeURIComponent(path.slice(3)).toUpperCase().replace(/[^A-Z0-9]/g, "");
    return new Response(null, {
      status: 303,
      headers: { Location: "/signup", "Set-Cookie": `mk_ref=${code}; Path=/; SameSite=Lax; Max-Age=${30 * 86400}` },
    });
  }

  if (path.startsWith("/lang/")) {
    const code = path.split("/")[2] === "en" ? "en" : "ar";
    const ref = request.headers.get("Referer") || "";
    let target = "/app";
    try { const u2 = new URL(ref); if (u2.host === url.host) target = u2.pathname + u2.search; } catch (_) {}
    return new Response(null, { status: 303, headers: { Location: target, "Set-Cookie": cookieSet("mk_lang", code, 365 * 86400) } });
  }

  if (path === "/admin") return handleAdmin(env, request, url);

  if (path === "/notifications") {
    const userId = await readSession(env, request);
    if (!userId) return new Response(null, { status: 303, headers: { Location: "/signup" } });
    await ensureSchema(env.DB);
    const rendered = await notificationsPage(env, userId, lang);
    await env.DB.prepare("UPDATE notifications SET read_at=? WHERE user_id=? AND read_at IS NULL").bind(nowIso(), userId).run();
    return html(rendered);
  }

  if (path === "/api/push/status") {
    const t = url.searchParams.get("token");
    if (!t || (t !== env.PUSH_TOKEN && t !== env.ADMIN_TOKEN)) return json({ error: "forbidden" }, 403);
    const uid = Number(url.searchParams.get("user") || 0);
    const r = await env.DB.prepare("SELECT COUNT(*) AS c FROM push_subs WHERE user_id=?").bind(uid).first();
    return json({ user: uid, subs: r.c || 0 });
  }

  if (path === "/api/push/test") {
    const t = url.searchParams.get("token");
    if (!t || (t !== env.PUSH_TOKEN && t !== env.ADMIN_TOKEN)) return json({ error: "forbidden" }, 403);
    const uid = Number(url.searchParams.get("user") || 0);
    const rows = await env.DB.prepare("SELECT endpoint,p256dh,auth FROM push_subs WHERE user_id=?").bind(uid).all();
    const subs = rows.results || [];
    const out = [];
    for (const sub of subs) {
      try {
        const r = await sendPushTo(env, sub, {
          title: "مينتكاش: التنبيهات شغالة ✅",
          body: "ده إشعار تجريبي. أول ما مكافأة اليوم تستناك، هنبعتلك واحد زي ده.",
          url: "/daily",
          tag: "test",
        });
        out.push({ status: r.status, gone: r.gone });
        if (r.gone) await env.DB.prepare("DELETE FROM push_subs WHERE endpoint=?").bind(sub.endpoint).run();
      } catch (e) {
        out.push({ error: String((e && e.message) || e) });
      }
    }
    return json({ user: uid, subs: subs.length, results: out });
  }

  if (path === "/api/push/run") {
    const t = url.searchParams.get("token");
    if (!t || (t !== env.PUSH_TOKEN && t !== env.ADMIN_TOKEN)) return json({ error: "forbidden" }, 403);
    return json(await runDailyPush(env));
  }

  if (path === "/api/push/key") {
    return json({ key: env.VAPID_PUBLIC_KEY || null });
  }

  if (path === "/api/push/subscribe" && request.method === "POST") {
    const userId = await readSession(env, request);
    if (!userId) return json({ error: "unauthorized" }, 401);
    await ensureSchema(env.DB);
    let body = {};
    try { body = await request.json(); } catch (_) { return json({ error: "bad_json" }, 400); }
    const endpoint = String(body.endpoint || "");
    const p256dh = String((body.keys && body.keys.p256dh) || "");
    const auth = String((body.keys && body.keys.auth) || "");
    if (!/^https:\/\//.test(endpoint) || !p256dh || !auth) return json({ error: "bad_subscription" }, 400);
    await env.DB.prepare(
      "INSERT INTO push_subs(user_id,endpoint,p256dh,auth,created_at) VALUES(?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id, p256dh=excluded.p256dh, auth=excluded.auth"
    ).bind(userId, endpoint, p256dh, auth, nowIso()).run();
    await logEvent(env, userId, "push_subscribe", {});
    return json({ ok: true });
  }

  if (path === "/api/push/unsubscribe" && request.method === "POST") {
    const userId = await readSession(env, request);
    if (!userId) return json({ error: "unauthorized" }, 401);
    let body = {};
    try { body = await request.json(); } catch (_) {}
    if (body.endpoint) {
      await env.DB.prepare("DELETE FROM push_subs WHERE user_id=? AND endpoint=?").bind(userId, String(body.endpoint)).run();
    }
    return json({ ok: true });
  }

  if (path === "/api/notifications/count") {
    const userId = await readSession(env, request);
    if (!userId) return json({ count: 0 });
    return json({ count: await unreadCount(env, userId) });
  }

  if (path === "/discover") {
    const userId = await readSession(env, request);
    if (!userId) return new Response(null, { status: 303, headers: { Location: "/signup" } });
    const filter = url.searchParams.get("f") || "all";
    await logEvent(env, userId, "view", { path: "/discover" });
    return html(discoverPage(filter, await loadOffers(env, filter), lang));
  }

  if (path.startsWith("/offer/")) {
    const userId = await readSession(env, request);
    if (!userId) return new Response(null, { status: 303, headers: { Location: "/signup" } });
    const id = Number(path.split("/")[2]);
    const all = await loadOffers(env, "all");
    return html(offerPage(all.find((o) => Number(o.id) === id), lang));
  }

  if (path === "/balance" || path === "/daily" || path === "/me") {
    const userId = await readSession(env, request);
    if (!userId) return new Response(null, { status: 303, headers: { Location: "/signup" } });
    await ensureSchema(env.DB);
    if (path === "/balance") { await logEvent(env, userId, "view", { path: "/balance" }); return html(balancePage(await balanceData(env, userId), lang)); }
    if (path === "/daily") return html(dailyPage(await dailyData(env, userId), lang));
    return html(mePage(await meData(env, userId), lang));
  }

  if (path === "/api/daily" && request.method === "POST") {
    const userId = await readSession(env, request);
    if (!userId) return json({ error: "unauthorized" }, 401);
    await ensureSchema(env.DB);
    const today = cairoDay(0);
    const exists = await env.DB.prepare("SELECT id FROM daily_claims WHERE user_id=? AND claim_day=?").bind(userId, today).first();
    if (!exists) {
      const before = await dailyData(env, userId);
      const amount = streakReward(before.streak);
      await env.DB.batch([
        env.DB.prepare("INSERT INTO daily_claims(user_id,claim_day,amount,created_at) VALUES(?,?,?,?)").bind(userId, today, amount, nowIso()),
        env.DB.prepare("INSERT INTO ledger(user_id,delta,kind,ref,created_at) VALUES(?,?,?,?,?)").bind(userId, ptsToPiasters(amount), "daily", today, nowIso()),
      ]);
      const dayNo = before.streak + 1;
      await notify(env, userId, {
        kind: "daily",
        title: "استلمت مكافأة النهاردة",
        body: `اليوم ${dayNo} في الستريك. بكرة في مكافأة تانية لو دخلت واستلمت.`,
        titleEn: "Today's reward is in",
        bodyEn: `Day ${dayNo} of your streak. There is another reward tomorrow if you check in and collect.`,
        href: "/daily",
      });
      if (dayNo === 7) {
        await notify(env, userId, {
          kind: "streak",
          title: "7 أيام متتالية",
          body: "وصلت لآخر درجة في سلّم المكافأة. المكافأة هتفضل ثابتة طول ما الستريك شغال.",
          href: "/daily",
        });
      }
      await logEvent(env, userId, "daily_claim", { amount, dayNo });
    }
    return new Response(null, { status: 303, headers: { Location: "/daily" } });
  }

  if (path === "/.well-known/assetlinks.json") {
    const body = JSON.stringify([{
      relation: ["delegate_permission/common.handle_all_urls"],
      target: {
        namespace: "android_app",
        package_name: "com.mintkash.app",
        sha256_cert_fingerprints: ["23:54:A5:CB:26:B6:9F:B4:25:50:5F:65:A9:7E:3A:D1:D3:1B:20:4B:19:E2:FB:09:6B:17:33:00:B1:D2:6D:7E"],
      },
        }]);
    return new Response(body, { headers: { "content-type": "application/json", "cache-control": "public, max-age=300" } });
  }

  if (path === "/") {
    const userId = await readSession(env, request);
    if (userId) return new Response(null, { status: 303, headers: { Location: "/app" } });
    await logEvent(env, null, "view", { path: "/" });
    return html(appHomePage(lang));
  }

  if (path === "/__v") {
    const probe = url.searchParams.get("p") || "/game/reaction.html";
    return new Response(JSON.stringify({ v: "c", path, probe, skip: !/\.[a-z0-9]+$/i.test(probe), full: url.pathname, href: request.url }), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  }
  if (path === "/signup") return html(signupPage("", env.TURNSTILE_SITE_KEY, signupClosed(env), lang));

  if (path === "/robots.txt") {
    return new Response("User-agent: *\nDisallow: /\n", {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" },
    });
  }

  // legal pages: serve the .html assets through the asset router so the
  // extensionless URLs work (Pages redirects *.html to the clean URL)
  if (path === "/terms" || path === "/privacy" || path === "/terms.html" || path === "/privacy.html") {
    const target = new URL(path, url.origin).toString();
    return env.ASSETS.fetch(new Request(target, { headers: { accept: "text/html" }, redirect: "manual" }));
  }

  // static assets (landing page, terms, privacy)
  const isFile = /\.[a-z0-9]+$/i.test(path);
  if (!isFile) return html(notFoundPage(), 404);
  const asset = await env.ASSETS.fetch(request);
  if (asset.status === 404) return html(notFoundPage(), 404);
  return asset;
}

export { notifText, proofDisplay, daysToFirstPayout, STREAK_LADDER, GAME_POINTS_PER_ROUND, GAME_ROUNDS_PER_DAY, MIN_FIRST_WITHDRAW, streakReward, pts, ptsToPiasters, GAMES };
