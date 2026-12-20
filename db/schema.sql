-- MintKash — D1 schema (SQLite)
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
  day TEXT                  -- Cairo day, for the one-payout-per-day rule
);
CREATE INDEX IF NOT EXISTS withdrawals_status ON withdrawals(status);

CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  name TEXT NOT NULL,
  meta TEXT,
  created_at TEXT NOT NULL
);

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
  credited_at TEXT
);
CREATE INDEX IF NOT EXISTS tr_sessions_user ON tr_sessions(user_id);

-- one row per invited user, written when the invitee's first survey is confirmed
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
