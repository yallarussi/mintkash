-- MintKash — D1 schema (SQLite)
--
-- meta holds the schema version the worker records after it has built the schema, so a fresh
-- isolate pays one row read instead of re-running every CREATE and ALTER in this file.
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
-- The worker also creates and migrates all of this at runtime (ensureSchema, SCHEMA_VERSION).
-- This file is the written record of what the live database holds; run it once on a fresh database.
-- Every amount is piasters (integer). 1000 points = 30 EGP, so 1 point = 3 piasters.

CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  phone TEXT UNIQUE NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  signup_ip TEXT,
  device_hash TEXT,
  asn INTEGER,
  country TEXT,
  points INTEGER NOT NULL DEFAULT 0,      -- game points counter (the money balance lives in ledger)
  referred_by INTEGER,                    -- user id of the inviter
  ref_code TEXT                           -- this user's own short invite code
);

CREATE TABLE IF NOT EXISTS email_codes(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- every movement of the balance, in piasters. balance = SUM(delta)
CREATE TABLE IF NOT EXISTS ledger(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  delta INTEGER NOT NULL,
  kind TEXT NOT NULL,        -- survey | daily | daily_bonus | referral | game | adjust
  ref TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ledger_user ON ledger(user_id);

-- الحمايتين دول بيمنعوا صرف نفس المرجع مرتين (سحب أو مكافأة لعبة) لو الكود اتصل مرتين
-- في نفس اللحظة. كانوا موجودين في الـworker بس، فأي قاعدة بتتبني من الملف ده كانت
-- بتطلع من غيرهم — نفس عيب withdrawals_one_per_day اللي اتصلح في 2d65073.
CREATE UNIQUE INDEX IF NOT EXISTS ledger_withdraw_once ON ledger(ref) WHERE kind='withdraw';
CREATE UNIQUE INDEX IF NOT EXISTS ledger_game_once ON ledger(ref) WHERE kind='game';
-- a referral pays once, for the inviter and the invitee, on the day the invitee takes their first
-- payout. The index is what makes two admin clicks in the same second impossible to pay twice.
CREATE UNIQUE INDEX IF NOT EXISTS ledger_referral_once ON ledger(ref) WHERE kind='referral';

CREATE TABLE IF NOT EXISTS surveys(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  provider TEXT NOT NULL,    -- theoremreach | cpx
  provider_tx TEXT UNIQUE NOT NULL,   -- idempotency key
  amount INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS surveys_user ON surveys(user_id);

CREATE TABLE IF NOT EXISTS withdrawals(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  amount INTEGER NOT NULL,
  method TEXT NOT NULL,      -- instapay | vodafone (legacy rows may hold fawry)
  wallet TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'requested',  -- requested | paid | failed (legacy: pending | approved | rejected)
  note TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  paid_ref TEXT,
  full_name TEXT,
  proofs_opt_in INTEGER NOT NULL DEFAULT 1,
  fail_reason TEXT,
  day TEXT,                 -- Cairo day, for the one-payout-per-day rule
  review_reason TEXT,       -- why a human has to look: first_payout, large, new_account, ...
  reviewed_at TEXT,
  reviewed_by TEXT,
  public_ref TEXT           -- MK-000123, the reference the user quotes back to us
);
CREATE INDEX IF NOT EXISTS withdrawals_status ON withdrawals(status);
-- One payout request per user per Cairo day. The worker also creates this guard at boot, but a
-- database built from this file alone must never exist without it.
CREATE UNIQUE INDEX IF NOT EXISTS withdrawals_one_per_day ON withdrawals(user_id, day) WHERE day IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS withdrawals_public_ref ON withdrawals(public_ref) WHERE public_ref IS NOT NULL;

-- every admin decision on a payout, in order, with who and why. A panel that only changes a status
-- is a panel nobody can audit afterwards.
CREATE TABLE IF NOT EXISTS withdrawal_reviews(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  withdrawal_id INTEGER NOT NULL,
  action TEXT NOT NULL,      -- approved | paid | failed
  note TEXT,
  actor TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS withdrawal_reviews_wd ON withdrawal_reviews(withdrawal_id);

CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  name TEXT NOT NULL,
  meta TEXT,
  created_at TEXT NOT NULL
);
-- /api/health reads this table twice on every call (newest postback, 24-hour tally by name). Without
-- this index both are full scans, and a monitor polling health pays for them out of the same daily
-- row-read budget as real users.
CREATE INDEX IF NOT EXISTS events_name_created ON events(name, created_at);
-- The sign-up and verify guards count events for one user in the last hour on every attempt. Without
-- a user_id-leading index that count reads every row of that name in the window, which is how one
-- staging run read 557,643 rows in a single minute.
CREATE INDEX IF NOT EXISTS events_user_name_created ON events(user_id, name, created_at);
CREATE INDEX IF NOT EXISTS users_ref_code ON users(ref_code);
CREATE INDEX IF NOT EXISTS users_device_hash ON users(device_hash);
CREATE INDEX IF NOT EXISTS users_signup_ip ON users(signup_ip);
CREATE INDEX IF NOT EXISTS email_codes_user_created ON email_codes(user_id, created_at);
CREATE INDEX IF NOT EXISTS withdrawals_user_status ON withdrawals(user_id, status);

CREATE TABLE IF NOT EXISTS daily_claims(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  claim_day TEXT NOT NULL,   -- Cairo day
  amount INTEGER NOT NULL,   -- points
  created_at TEXT NOT NULL,
  UNIQUE(user_id, claim_day)
);

-- TheoremReach sends only transaction_id on the reward callback, so each wall launch is recorded here.
CREATE TABLE IF NOT EXISTS tr_sessions(
  transaction_id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  credited_at TEXT,
  -- the network the person opened the wall from: the callback comes from the provider's servers,
  -- so this row is the only honest record of whether the person was on a phone line or a rented box.
  ip TEXT,
  asn INTEGER,
  country TEXT,
  net_class TEXT             -- egypt_carrier | datacenter | vpn | unknown
);
CREATE INDEX IF NOT EXISTS tr_sessions_user ON tr_sessions(user_id);

-- one row per invited user, written when the invitee's first survey is confirmed. amount = 0 means the
-- bonus was held (too many referrals from one network); credited_at NULL with amount > 0 means earned
-- but not paid yet: it becomes money when the invitee takes their first payout.
CREATE TABLE IF NOT EXISTS referrals(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  referrer_id INTEGER NOT NULL,
  referee_id INTEGER NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  credited_at TEXT,
  amount INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS referrals_referrer ON referrals(referrer_id);

CREATE TABLE IF NOT EXISTS push_subs(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  endpoint TEXT UNIQUE NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS push_subs_user ON push_subs(user_id);
CREATE TABLE IF NOT EXISTS push_runs(day TEXT PRIMARY KEY, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS notifications(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  href TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS notifications_user ON notifications(user_id);

CREATE TABLE IF NOT EXISTS offers(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  minutes INTEGER NOT NULL DEFAULT 5,
  reward INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  url TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS game_sessions(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  nonce TEXT UNIQUE NOT NULL,
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  score_ms INTEGER,
  reward INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  game TEXT
);
CREATE INDEX IF NOT EXISTS game_sessions_user ON game_sessions(user_id);

-- reliability layer (added 2026-12-20): TheoremReach events, unattributed completions, reversals.
CREATE TABLE IF NOT EXISTS tr_events(
  enc_salt TEXT PRIMARY KEY,        -- TheoremReach's event id; they retry for ~a week, so this is the dedupe key
  kind TEXT,                        -- reversal | ban | unknown
  user_id INTEGER,
  payload TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tr_orphans(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id TEXT,
  reward INTEGER,
  partner_id TEXT,
  payload TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tr_orphans_tx ON tr_orphans(transaction_id);
CREATE TABLE IF NOT EXISTS reversals(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_tx TEXT UNIQUE,
  user_id INTEGER,
  amount INTEGER,                   -- what we had credited, piasters
  clawed INTEGER,                   -- what we actually took back
  shortfall INTEGER,                -- what the user had already spent
  created_at TEXT NOT NULL
);

-- the ops worker's own tables (it creates them itself; listed here so a fresh database is complete)
CREATE TABLE IF NOT EXISTS ops_state(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ops_runs(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, ok INTEGER, alerts INTEGER, detail TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ops_recon(day TEXT PRIMARY KEY, tr_conversions INTEGER, our_credits INTEGER, delta INTEGER, revenue_usd REAL, our_cost_egp REAL, ok INTEGER, detail TEXT, created_at TEXT NOT NULL);
