# MintKash reliability runbook

Everything here is built, deployed and tested as of 2026-12-20. If you are reading this because
something broke, jump to [Alerts](#alerts) or [Rollback](#rollback).

## Money leaves the balance when it is paid, not when it is requested

A requested payout stops being spendable immediately (`available = total - open`), and a **paid** payout
writes exactly one ledger row: `delta = -amount`, `kind = 'withdraw'`, `ref = 'wd:<withdrawal id>'`, in
the same batch as the status change. Without that row a paid user sees their whole balance come back and
can request the same money again the next day. This was a real defect until 2026-12-20. The full picture,
including what a payout row looks like at every stage and the query that checks it, is in
[Payouts, end to end](#payouts-end-to-end).

## The gate also checks the login-code caps

`./deploy.sh` deploys the same commit to a preview branch of the staging project (`caps-check`) before
it touches production. That preview is bound to its own empty database, `mintkash-caps`, with the caps
turned down (`CODE_PER_ACCOUNT_HOUR=2`, `CODE_PER_IP_HOUR=3`). `tests/caps.mjs` then proves four things
there: three code requests from one network are allowed and the fourth is refused with a 429 that says
why; a request carrying `CODE_PER_ACCOUNT_HOUR=9999` in its query or headers is still refused, so the
limits come from the worker's configuration and not from anything a caller sends; and a third code for
one account inside the hour is refused with the account message rather than the network one.

The production values are 6 per account and 12 per network per hour. The low numbers exist only in the
preview configuration, so a full gate run never exhausts the limits the functional suite needs. Set
`CAPS_D1_ID` (the `mintkash-caps` database id) or the gate skips this step and says so.

## Changing a staging environment

**Never round-trip a config you read back.** Secrets come back empty, and writing them back is a delete.

`GET /pages/projects/<name>` returns every secret as an empty string, because Cloudflare never gives
secret values back. Patching that object straight back writes the empty strings and wipes the secrets:
sign-in then answers 500 with an HMAC key-length error. It happened on 2026-12-20 and the gate caught it
on staging before production was touched. Build the `deployment_configs` you send from the values you
hold (the staging secrets are in the vault), never from a config you just read, and redeploy afterwards,
because a deployment runs with the values that were in place when it was deployed.

## What runs where

| Thing | Where | What it is |
| --- | --- | --- |
| App | `mintkash-app` → https://app.mintkash.com | Cloudflare Pages worker, D1 `mintkash-db` (`2002ee11-86be-43f3-ab7e-f4f9a6b18511`) |
| Site | `mintkash` → https://mintkash.com | Static marketing site, shipped from `site/` |
| Staging | `mintkash-staging` → https://mintkash-staging.pages.dev | Same worker, its **own** D1 `mintkash-staging` (`afb5649f-80cd-48d5-9042-7deb9fd6fec1`) |
| Watcher + reconciler | `mintkash-ops` → https://mintkash-ops.rossi-lel-shoghl.workers.dev | Worker, cron every 5 min and daily 06:00 UTC |
| Tests | `tests/critical.mjs` | 40 checks, run by `deploy.sh` before production |
| Deploy | `deploy.sh` | staging → tests → production, same commit |
| Alert inbox | `paselabdallah4@gmail.com` | From `MintKash Ops <ops@yallarussi.com>`, subject starts `[MintKash]` |

The app answers **`GET /api/health`** with the deployed commit, schema version, database reachability,
the last TheoremReach callback and the last credit. Every other part of this system checks it first.

## The daily check

At 06:00 UTC (08:00 Cairo) the ops worker compares TheoremReach's conversion count for the previous
UTC day with the number of surveys we credited, and emails the result. One email a day either way, so
silence means the reconciler itself is broken (which the watcher also alerts on).

Reading it:

- **`Difference 0`** — nothing to do.
- **`We credited FEWER`** — the failure that matters: someone did a survey and got nothing.
  1. Open `publishers.theoremreach.com/exports`, generate the Transactions export for that UTC day.
  2. `node scripts/reconcile.mjs --csv <file> --date <day> --direct` lists the transaction ids they
     have that we do not, with the user on our side where we have a row.
  3. Credit by hand through the TR dashboard users page or an `adjust` ledger row, and note it.
- **`We credited MORE`** — a duplicate credit, a credit for a reversed transaction, or their report
  has not settled for that day yet (check again the next day before acting).

Per-transaction detail only exists in that CSV; their reporting API gives per-day counts only.

## Alerts

The watcher runs every 5 minutes and emails at most once per condition per 6 hours, except
`code_refused_burst`, which is at most once an hour because the thing it counts is counted over an hour.
Every alert names the endpoint, the user or the transaction.

| Key | Meaning | First action |
| --- | --- | --- |
| `path:*` | A public path answered something other than 200 | `curl -I` it; check the last deployment (`./deploy.sh status`) |
| `health` | `/api/health` is not ok, or the database is unreachable from the app | Check the D1 dashboard; if the app is down, roll back |
| `badhash_real` | A postback had a valid transaction id but a hash we rejected | A real completion was lost. Check `TR_SECRET_KEY` and the secondary key in the publisher dashboard, then credit the user by hand |
| `badhash_spike` | 5+ hash failures, none matching a wall session | Usually probing. Nothing to do unless it keeps up |
| `app_errors` | The app recorded a `server_error` / `credit_error` / `referral_error` | The alert carries the path, user and message |
| `http_5xx` | 5xx responses on the API | Roll back if it started with a deploy |
| `http_4xx` | 20+ client errors (not 401) in 12 minutes | Usually a client change; the alert lists the paths |
| `payout_stuck:<id>` | A payout request has waited over 24 hours | Approve or fail it in `/admin`; the user is waiting |
| `payout_failed:<id>` | A payout was marked failed | Confirm the user was told, and that the balance was restored |
| `orphan:<id>` | A valid completion we could not attach to any user | Find the user in the TR dashboard and credit them by hand |
| `reversal_short:<tx>` | A reversal could not be taken in full | The balance was clamped at zero and the account flagged; decide whether to pursue |
| `recon_missing` | Yesterday's reconciliation did not run by 10:00 Cairo | Check the worker's cron history and the TR credentials |
| `code_refused_burst` | 25+ signup code refusals in the last hour, per account or per network | The caps are working, so this is not an outage. Look at the networks in the alert; if it is one address it is a script, if it is many it may be real users and the caps need raising |

`GET /status` on the worker (header `X-Ops-Token: <ALERT_TOKEN>`) returns the whole current picture
as JSON, including the last 7 reconciliations.

### Why the signup refusals are counted separately

A 429 on the signup form is the caps working, so it is not an error and it does not appear in the 4xx
count. The app writes a `code_refused` event at each cap return, and `runWatch()` says one line when 25
of them land in an hour. What the line means and what to do about it is in
[When the caps fire at scale](#when-the-caps-fire-at-scale-code_refused).

### Banned stops earning. Flagged does not.

`users.status = 'banned'` (set only by a TheoremReach ban event) blocks survey credits and withdrawal
requests. `users.status = 'flagged'` is set by our own reversal logic when a clawback could not be
taken in full, on a user who may be entirely innocent, so a flagged account **keeps earning** and stays
visible in the alerts digest for a human to look at. Do not "fix" this by blocking flagged accounts:
cutting off someone's income because a survey panel reversed a completion would be worse than the abuse
it is meant to prevent.

## Sign-up, sign-in, and the caps

Read this before touching anything in the signup path. It is the only place a stranger can create
something on the platform, so it is where the caps live and where they matter.

### Opening and closing the door

Sign-up is **open to everyone by default**. The code checks `SIGNUP_CLOSED` and nothing else:

- `SIGNUP_CLOSED` unset, or anything other than `"1"` → open. Any address can sign up.
- `SIGNUP_CLOSED="1"` → closed to the public. Only the addresses in `SIGNUP_ALLOWLIST` (comma separated,
  Basel's address by default) get through, so accounts can still be made while the door is shut.

To close it: set `SIGNUP_CLOSED=1` as a variable on the Pages project and redeploy (a Pages deployment
runs with the values that were in place when it was deployed). To open it: remove the variable or set it
to `0`, and redeploy. The signup page shows a "testers only" note to everyone while it is closed, and the
gate fails if that note is visible, so a closed door cannot ship silently.

`SIGNUP_OPEN` is **retired**, the code ignores it, and it was **deleted from the production project on
2026-12-20**, together with `PAYOUTS_OPEN`. Both were still sitting there at `0`. The current worker never
reads either one, so they were inert - but a rollback to a deployment from before the change would have
read them and quietly closed signup and payouts at the exact moment someone was trying to restore
service. A dead flag that a rollback revives is worse than a live one, which is why they are gone rather
than left alone. Do not bring either back: a door that closes because someone forgot to set a variable is
a door nobody can trust.

### The rule that holds the whole thing up

**The login code always goes to the email on the account, never to an email the caller typed.**
Possession of that address is the proof of identity, and nothing in the request can redirect where the
proof is sent.

What `/signup` does with the email and phone it is given:

| What they typed | What happens |
| --- | --- |
| email on account A, phone on account A | code to A's email, verify form |
| email on account A, phone on another account B | **409**. A real conflict: one phone behind many accounts is the shape of fraud |
| email on account A, phone on no account (a mistyped digit) | code to A's email, verify form. No lockout |
| email on no account, phone on account A | code to A's email, and a page naming it **masked** (`a***@example.com`) with no form. They recognise it, retype it, and the same code works |
| neither on an account | a new account |

The masked page exists so a mistyped phone is not a dead end, without ever printing an address the
caller did not already type. That is deliberate; do not "fix" it into showing the address.

### The row is created after the code, never before

For a **new** account the order is: check the caps, send the code, then insert the `users` row. If the
mail provider refuses the send, no row is created and the page says the email cannot be sent right now.

It used to be the other way round, and on 2026-12-21 that produced user id 14: a row for an address the
provider had rejected (`@example.com` is reserved and Resend refuses it), an account that could never
receive a code, and a 503 to the person. A row that does not exist is easier to explain than a row stuck
half-made, and it does not inflate every user count in the meantime.

`node tests/signup-order.mjs` holds this by running the real handler twice against a database shim, once
with the provider refusing and once accepting. It is part of the deploy gate, so a change that restores
the old order fails the deploy instead of reaching production. It needs no network and no staging.

**User id 14 is that row and is not a user.** It stays in the table as a record of the bug rather than
being deleted, and it carries `status='qa'` - the marker the seeded staging accounts already use and the
public proofs page already filters on. The admin dashboard, `/api/health` and the ops watcher all count
`COALESCE(status,'active')<>'qa'`, so id 14 is out of every count of people:

```sql
-- people, as the platform reports them
SELECT COUNT(*) FROM users WHERE COALESCE(status,'active')<>'qa';
-- accounts that can never verify, for comparison
SELECT id, email, status, created_at FROM users WHERE COALESCE(status,'active')='qa';
```

Any account created for testing in production gets `status='qa'` for the same reason. Every real signup
from now on either received a code or never came into being, so no other id needs special treatment.

### Every cap, what it counts, and where it lives

| Cap | Value in production | Where it lives | What happens when it is hit |
| --- | --- | --- | --- |
| Human check | enforced | `TURNSTILE_ENFORCE=1` plus `TURNSTILE_SECRET` and `TURNSTILE_SITE_KEY` on the Pages project | A POST without a valid Turnstile token is refused before anything else runs |
| Seconds between code sends to one account | 60 | hard-coded in the signup handler in `_worker.js` | The same verify page is returned and no new code is sent, so it looks like nothing happened |
| Code sends per account | 6 an hour | `CODE_PER_ACCOUNT_HOUR`, default 6 in the code | 429 "Too many codes for this account in the last hour" |
| Code sends per network | 12 an hour | `CODE_PER_IP_HOUR`, default 12 in the code | 429 "Too many requests from this network" |
| Accounts per device | 2 | `SIGNUP_DEVICE_CAP`, default 2 | 429 "This device already has two accounts". The device is a server-set HttpOnly cookie, not a form field, so it cannot be forged from a script |
| Accounts per network | 5 in 24 hours | `SIGNUP_IP_CAP`, default 5 | 429 "The sign-up limit for this network is reached for today" |
| Codes per verify attempt | 5 wrong tries burn the code | hard-coded in the verify handler | The code is marked used and a fresh one is needed |

Every one of these refusals writes a `code_refused` or `http_error` row, so the counters below are the
truth about what is being turned away. If a real person is caught by a cap, the fix is to raise that one
number for the whole platform, not to remove the cap; the caps are the only thing standing between a bot
and a lot of free points.

Staging runs the same code with the caps raised (`SIGNUP_IP_CAP=500`, `CODE_PER_IP_HOUR=200`,
`CODE_PER_ACCOUNT_HOUR=50`) because the test suite creates many accounts from one address. The caps
themselves are exercised separately on a preview build with its own empty database at 2 and 3, which is
the "login-code caps" step in the gate.

### When the caps fire at scale: `code_refused`

Every refusal writes an event named `code_refused` with `reason` (`account_cap` or `ip_cap`), the
network and the count that tripped it. The watcher counts those over the last hour and, at 25, sends one
line: how many, split by reason, and from how many distinct networks. It is capped at one email an hour.

A 429 on signup is the system working, so it does not appear in the 4xx error count and is not an
outage. What the line tells you is which of two things is happening:

- **One or two networks.** A script hitting the form. Leave the caps alone. Check whether the accounts it
  managed to create are verified; the signup-side caps stop the rest.
- **Many networks, many refusals.** Either a distributed attempt or real people being turned away by
  caps that are too tight for the traffic. Look at whether the refusals are `account_cap` (people
  re-requesting codes) or `ip_cap` (whole networks blocked, which is what a shared mobile carrier looks
  like). `account_cap` at volume is usually real users on a bad connection.

To look without waiting for an email: `GET /status` on the ops worker (header `X-Ops-Token`) returns
`checks.codeRefused` with the same numbers, and the database has the rows
(`SELECT meta, created_at FROM events WHERE name='code_refused' ORDER BY id DESC`).

### Watching it from the database

```sql
-- who signed up, and did they finish
SELECT id, email, email_verified, country, asn, signup_ip, created_at
FROM users ORDER BY id DESC LIMIT 50;

-- what is being refused, and why
SELECT meta, created_at FROM events WHERE name='code_refused' ORDER BY id DESC LIMIT 50;

-- signups per hour today
SELECT substr(created_at,1,13) AS hour, COUNT(*) FROM users
WHERE created_at >= '2026-12-20T00:00:00Z' GROUP BY hour ORDER BY hour;
```

An account that never verifies is a person who gave up or a script that could not read the inbox. Many
unverified accounts from one ASN is the shape of automation; a few from different networks is people.

## Payouts, end to end

This is the only path where a user's money leaves the platform, and the only one where a mistake costs
cash rather than points. Read the whole section before changing anything in it.

### What a payout actually is

**A withdrawal request writes a row. Nothing pays it out.**

`POST /api/withdraw` inserts into `withdrawals` with `status='requested'` and returns. There is no rail,
no queue worker and no automatic transfer: the platform holds no connection to InstaPay or Vodafone Cash.
The money moves when a human moves it. They open `/admin` with the admin token, send the money by hand,
and record the reference; that sets `status='paid'` and, in the same batch, writes the ledger row
`-amount, kind='withdraw', ref='wd:<id>'`. Until that moment the user's balance is untouched and their
request is waiting.

So the `payout_stuck:<id>` alert past 24 hours means **go and pay this one**. It does not mean the system
will pay it, and it is not evidence of a transfer that never started.

The site says the same thing in the same terms: withdrawals are open from 50 EGP, the request is
reviewed, the transfer is made, and no fixed time is promised. If this paragraph and the copy ever
disagree, one of them is lying to the next person who reads it.

### Opening and closing payouts

Payouts are **open by default**, the same shape as signup. The code checks `PAYOUTS_CLOSED` and nothing
else: unset or anything other than `"1"` means open, `PAYOUTS_CLOSED="1"` closes them and every request
is refused with "Withdrawals are not open yet." Closing and opening both need a redeploy, because a Pages
deployment runs with the values that were in place when it was deployed.

`PAYOUTS_OPEN` is **retired** and ignored, and it was deleted from the production project on 2026-12-20
(see the signup section for why a dead flag is worth deleting). Do not bring it back: signup is open to
everyone, so a payout door that closes because a variable is missing or stale only catches people after
they have done the work.

While payouts are open, a request that nobody pays for 24 hours raises a `payout_stuck:<id>` alert, which
emails. That alert keys on the withdrawal's status and age, not on this flag, so it works whichever way
the door is set.

### The money model

Every amount in the database is in **piasters** (100 piasters = 1 EGP). Users see points. The rate is one
constant, `PIASTERS_PER_POINT = 3`, so 1000 points = 30 EGP. Points are converted when they are credited:
the ledger, the balance and the withdrawal record are all in piasters, and the withdrawal form takes an
EGP amount and compares it against a piaster balance.

The rules, with the numbers production runs:

| Rule | Value | Where |
| --- | --- | --- |
| First payout minimum | 50 EGP (5000 piasters) | `MIN_FIRST_WITHDRAW` |
| Every payout after that | 100 EGP (10000 piasters) | `MIN_NEXT_WITHDRAW` |
| How often | one per 24 hours (Cairo day) | hard-coded in the withdrawal handler |
| Monthly ceiling | 4,000 EGP in 30 days | `MONTHLY_CAP_PIASTERS` |
| One wallet address | one account, forever | a uniqueness check against every other withdrawal |
| Available balance | `total - open` | `userStats()` / `balanceData()` |

A payout is **open** from the moment the user asks until a human pays it or it fails. Open means
`requested`, `pending` or `approved`: one definition, `OPEN_WITHDRAWAL_STATUSES`, used for the pending
amount, for available, and for the monthly cap window. Do not write that list anywhere else.

### What the user sees

`POST /api/withdraw` with `amount` (EGP as a decimal), `method` (`instapay` or `vodafone`), `wallet` and
`full_name`. It answers a 303 to `/withdraw?ok=1` on success, or `/withdraw?err=<message>` with the
reason. The checks run in this order, and the order matters when you are reading a refusal:

1. payouts not closed (`PAYOUTS_CLOSED` unset or anything other than `"1"`), account not banned
2. the minimum for this user (50 EGP first, 100 EGP after)
3. the amount against the available balance
4. the monthly ceiling
5. the full name and the wallet format
6. one payout per 24 hours
7. this wallet is not already on another account

A refusal is always the first rule that failed, so "above your available balance" means the daily rule
was never reached. That distinction is what makes a test meaningful: at a 52 EGP balance a second
request is refused by the minimum, not by the day, and it looks the same in a test result.

Read the account back with `GET /api/v1/balance` (`available`, `pending`, `paid`, `total`, in piasters)
and `GET /api/v1/withdrawals` (`payoutsOpen`, `min`, `monthlyCap`, `requests[]`, `pending`).

### What a human does, and exactly what it writes

Payouts are decided by hand in `/admin` (`ADMIN_TOKEN`), where each request shows the user's email, phone
and amount. Two actions:

- **approve** with a transfer reference. Writes `status='paid'`, `decided_at`, `paid_ref` on the
  withdrawal **and**, in the same database batch, one ledger row: `delta = -amount`, `kind = 'withdraw'`,
  `ref = 'wd:<withdrawal id>'`. The reference is keyed on the withdrawal id rather than the typed
  reference, so correcting a reference cannot duplicate the debit, and a partial unique index
  (`ledger_withdraw_once`, on `ledger.ref` where `kind='withdraw'`) makes it idempotent: a second click
  changes no status and adds no row.
- **fail** with a reason. Writes `status='failed'`, `decided_at`, `fail_reason`. Nothing leaves the
  ledger, because nothing was paid; the balance was never reduced by the request, only held.

The row through its life, for a 50 EGP payout from a 102 EGP balance:

| Moment | withdrawal.status | ledger | balance page |
| --- | --- | --- | --- |
| before asking | — | `+10200 survey` | available 102.00, pending 0, total 102.00 |
| asked | `requested` | unchanged | available 52.00, pending 50.00, total 102.00 |
| paid | `paid` + `paid_ref` | `+10200 survey`, `-5000 withdraw wd:<id>` | available 52.00, pending 0.00, paid 50.00, total 52.00 |
| failed | `failed` + `fail_reason` | unchanged | available 102.00, pending 0.00, total 102.00 |

**If a paid payout does not have its `withdraw` ledger row, stop and fix it before anything else.** That
was a real defect until 2026-12-20: the status changed, the ledger did not, and because available is
`total - open` the money came straight back, so a user who was paid could request the same money again
every 24 hours until the monthly cap. The same missing row also makes `outstandingPiasters` overstate the
liability by everything ever paid, and makes a reversal claw back from money that has already left.

To check a specific payout:

```sql
SELECT w.id, w.amount, w.status, w.paid_ref, w.decided_at,
       (SELECT COUNT(*) FROM ledger WHERE kind='withdraw' AND ref='wd:'||w.id) AS withdraw_rows
FROM withdrawals w ORDER BY w.id DESC LIMIT 20;
```

`withdraw_rows` must be 1 for every `paid` row and 0 for everything else.

### When a completion is reversed after the payout

TheoremReach can reverse a survey weeks later. The clawback takes `min(the reversed amount, what is left
in the ledger)`, never below zero, records the shortfall in `reversals`, and sets the account
`status='flagged'`. Flagged accounts **keep earning and can still ask for a payout**: a reversal on
someone who may be entirely innocent must not cut off their income. The shortfall shows in the alerts
digest for a human to look at. Banned, which only a TheoremReach ban event sets, is the one that stops
earning.

### The numbers a payout leaves behind

- `surveys` — the credited completion, one row per provider transaction
- `ledger` — every movement, including the `withdraw` row when a payout is paid
- `withdrawals` — the request and its fate
- `reversals` — any clawback, with `amount`, `clawed` and `shortfall`
- `events` — `withdraw_request`, `withdraw_paid`, `reversal_clawed`

The daily reconciliation compares credited completions against TheoremReach, and the watcher alerts on
payouts stuck over 24 hours, failed payouts, reversals that could not be taken in full, and credits that
could not be attached to anyone.

## Deploying

**Step one, in every new task: get the token out of the vault.** Every task agent has its own vault view,
so a token another task used is not lying around in yours. One command brings it in, and the file it
writes is private and temporary:

```bash
tools vault write-file --name 'Cloudflare API token - mintkash reliability (D1+Pages+Workers)' \
  --key password --return-channel app_chat --json
# -> {"path": "/home/sandbox/.vault/.../password", ...}   read it inside the command, never print it
```

```bash
export CLOUDFLARE_API_TOKEN=$(cat /home/sandbox/.vault/.../password)
export CLOUDFLARE_ACCOUNT_ID=8c551e84b4d76e31e0f0634dee2ad4a7
export STAGING_TR_SECRET_KEY=...       # the staging TheoremReach secret, for the test postbacks
./deploy.sh
rm -f /home/sandbox/.vault/.../password
```

**Do not copy the token into a shared file to save that step.** That is exactly what went wrong on
2026-12-21: a copy sat in `/tmp/cf-tok2.txt`, its origin stopped being obvious within hours, and the next
person could not tell whether it was a live credential or a leftover. The vault entry is the single
source; the file exists for one command and then it is gone.

The token is a **user** vault entry (`is_agent_entry: false`), not an agent's, so it survives the task
that created it. Its name says "reliability" because that lane created it; the name is a label, not a
permission.

What the deploy enforces:

What it enforces:

1. Refuses to deploy if `.dev.vars` is in the directory (it would be published as a public asset).
2. Ships only the app: `.git`, `docs/`, `tests/`, `scripts/`, `ops/`, `db/` and `.dev.vars` never reach the CDN.
3. Deploys to staging and waits until `/api/health` on staging reports **this exact commit**.
4. Runs the 40 critical-path checks against staging. Any failure stops there; production is untouched.
5. Deploys the same commit to production and waits until production reports it.
6. Runs the read-only smoke against production.

The commit in `/api/health` is Cloudflare's own `CF_PAGES_COMMIT_SHA` for the deployment, so it is
evidence, not a label the script writes. `./deploy.sh status` shows both sides.

### A static asset that changes needs a new version number

`/assets/*` is served `public, max-age=31536000, immutable`. A page that asks for the old hash gets the
old bytes for a year, so a change to `site.css` or `join.js` that nobody re-stamps ships nothing at all -
the file on disk is new, the edge serves the old one, and every local check passes. This happened twice
in one night.

The rule: **the `?v=` on every asset reference is the md5 of the file it points at.** Two things enforce
it and one command fixes it:

```bash
node scripts/stamp-assets.mjs site           # rewrite every ?v= from the files
node scripts/stamp-assets.mjs site --check   # exit 1 if anything is stale
```

`verify-artifact.mjs` fails the deploy on the check `every ?v= is the hash of the file it points at`, so a
stale stamp cannot reach production. Never edit a hash by hand without the file, and never edit the file
without re-stamping - that is how a change becomes invisible.

### The first request after a deploy can 500 once

On 2026-12-21 the production smoke failed on `/game/reaction.html` returning 500 on the first request
after the upload, then passed a minute later on a re-run. Treat a single 500 in the smoke as warm-up
**only if a re-run is green**:

```bash
node scripts/smoke.mjs --base https://app.mintkash.com --commit <sha>
```

If it happens on two deploys in a row, it is a bug and not warm-up, and the deploy is not finished.

### The artifact is checked before it is uploaded

`build_dist()` ends by running `scripts/verify-artifact.mjs` on the directory it just built, and
`deploy_one()` refuses any directory that carries no `.verified` stamp from that run. A status code is
not proof: a deploy that answers 200 with the wrong page is the failure this catches. Each page has to
answer and carry a string only that page has.

```
verify-artifact failed: /terms answers 200 with its own content — status 200, 148 bytes, marker MISSING
```

Any project the gate deploys does the same before its upload. The marketing site ships this way too;
[The marketing site ships from `site/`](#the-marketing-site-ships-from-site) below has the details.

The same rules can be pointed at what a site is serving right now:

```bash
node scripts/verify-artifact.mjs --live https://app.mintkash.com --kind app
node scripts/verify-artifact.mjs --live https://mintkash.com --kind site
```

Run both after anything changes what is being served, including a deploy by someone else. A guard
checked against last night's output is a guard checked against the wrong thing.

## The marketing site ships from `site/`

`site/` is the marketing site: the exact 33 files mintkash.com serves, committed byte-identical to what
was live at 2026-12-20 18:00 EET. It is the source of truth. If `site/` and the live output ever
disagree, the disagreement is the bug, and `./deploy.sh site` fails on it rather than shipping it.

```bash
./deploy.sh site        # verify site/, deploy it, verify mintkash.com, compare every byte
```

It goes through the same two steps as the app and no others:

1. `verify_artifact "$SITE_DIST" site` — serves `site/` locally and asks for all 15 routes plus the
   files that are not pages. Each route carries that page's own `<title>` as its marker, so a page
   swapped for another page answers 200 and still fails. `ads.txt` is deliberately empty.
2. `deploy_one "$SITE_PROJECT" main "$SITE_DIST" site` — the same function the app uses, including its
   refusal to upload a directory that was never verified. There is no second upload path.

Then it asks the live domain for all 15 routes again and compares all 32 served files with `site/`
byte for byte. Any failure rolls mintkash.com back to the deployment that was canonical before.

**The stylesheet version is the one trap.** Every page carries `site.css?v=<md5 of the file, 8 chars>`,
and `docs/guides/build.py` carries its own copy of that version. Regenerate the guides without bumping
it and every guide page silently points at a stale stylesheet: the bytes change, the cache does not,
and the deploy would ship it. `verify_artifact` will not catch that, so run this before regenerating:

```bash
md5sum site/assets/site.css | cut -c1-8      # what every page must say
grep -o 'site\.css?v=[a-f0-9]*' site/index.html
```

Change the version in the pages *and* in `build.py`'s constant in the same commit, then rebuild the
guides into `site/guides/`, then `./deploy.sh site`.

## Rollback

```bash
./deploy.sh rollback          # previous deployment
./deploy.sh rollback <id>     # a specific one
```

Measured on staging on 2026-12-20: **1 second** from the call to traffic being served by the previous
deployment, confirmed by the deployment URL that `/api/health` reports. Cloudflare keeps every previous
deployment, so this works weeks later. After a rollback the project's `canonical_deployment` is the one
serving; `latest_deployment` is still the newer, unserved build. `./deploy.sh status` reads canonical.

**What happens to the data.** D1 is not part of a deployment and is **not rolled back**. Writes made
between the bad deploy and the rollback stay. Two consequences:

- Schema is additive (`ensureSchema` only does `CREATE ... IF NOT EXISTS` and swallows failed `ALTER`s),
  so the old code runs against the newer schema without breaking. Nothing is dropped on a rollback.
- Bad *writes* survive a rollback: a wrong credit is still wrong. Rollback stops the bleeding, it does
  not undo damage. Fix data with a compensating `ledger` row (`kind='adjust'`), never by editing
  history, so the user can be shown a record. The daily reconciliation is what finds these.

Rolling back does not change the commit that staging is on. Run `./deploy.sh` again once the bug is
fixed; the gate applies again.

## Staging

- https://mintkash-staging.pages.dev, its own database, its own `SESSION_SECRET`, `ADMIN_TOKEN` and
  `TR_SECRET_KEY`. A staging postback cannot be replayed against production because the secrets differ.
- Deliberately different from production, and only for testing: `SURVEY_WALL_OPEN=1`, `DEV_SHOW_CODE=1` (the login code is printed on the page), `TURNSTILE_SECRET`
  empty with `TURNSTILE_ENFORCE=0` (no human check), `RESEND_API_KEY` empty (no email is sent),
  `SIGNUP_IP_CAP=500` (the suite creates accounts from one address), `TR_API_KEY=staging-not-used`
  (nothing can reach TheoremReach from staging).
- To wipe it: `npx wrangler d1 execute mintkash-staging --remote --command "DELETE FROM users"` plus
  the tables you care about, or recreate the database. The suite is written to tolerate leftovers.

### Staging test accounts

**These two accounts are permanent test infrastructure, not leftovers.** They are the only accounts
that can walk the paths nobody else can walk safely: a payout request where the user's own money leaves,
and a refusal when the balance is too small. Anything that touches money on staging is checked with
them, so they are expected to exist and to be found in the database in six months' time. Do not delete
them, and do not rename them: every payout walkthrough assumes these addresses. The gate itself creates
its own throwaway accounts and does not depend on these two.

They are created and re-armed by `node scripts/seed-staging.mjs` (needs `CF_API_TOKEN`, `CF_ACCOUNT_ID`,
`STAGING_D1_ID`). The script is idempotent and safe to run any time. It clears the payout account's
earlier withdrawal requests, sets both balances back to their fixtures, and re-arms both codes. Run it
before any payout walkthrough, and again afterwards if a request was left behind.

| Email | Phone | Code | Balance | What it is for |
| --- | --- | --- | --- | --- |
| `seed-test@mintkash.test` | `01000000009` | `111111` | 9.00 EGP | under the 50 EGP minimum: exercises the refusal |
| `seed-payout@mintkash.test` | `01000000008` | `222222` | 200.00 EGP | can request a payout, and a second attempt after a 50 EGP payout still clears the 100 EGP minimum, so the 24-hour rule is what refuses it |

**Why the payout account holds 200 EGP and not 100.** A 50 EGP first payout leaves 150, so a second
request of 100 EGP clears the 100 EGP minimum that applies after a first payout, clears the available
balance, and can only fail on the rule the test is actually about: one payout per 24 hours. At 100 EGP
the second attempt was refused by the minimum instead, which looks identical in a test result and proves
the wrong rule. If you change this number, keep it above 150 EGP or the daily-rule check stops testing
the daily rule.

**The seeded code is shadowed by the signup form.** The code in the table works when it is posted
straight to `/api/verify`, or typed into `/verify`. If someone submits the `/signup` form first, the app
issues a new code and, because staging runs with `DEV_SHOW_CODE=1` and no email key, prints it on the
page. That new code is the newest unused one, so the seeded code stops working until the seed is run
again. This is the single most common way to lose ten minutes here.

**To use the seeded code, go to `/verify`, not `/signup`.** On staging:
https://mintkash-staging.pages.dev/verify, type the address from the table and the code, and you are in.
If you would rather use the signup form, it works too, but it takes email and phone together, an existing
email with a different phone answers 409 and never shows the code field, and the code it issues replaces
the seeded one on screen. Both accounts are `status='qa'` (hidden from the public proofs page) and carry
"seed-test" in the address so they can never be mistaken for real users.

## What the app does not have yet

Two things are true on 21 December 2026 and are recorded here rather than fixed, because both are
product decisions, not defects:

**The offers catalogue is empty.** `SELECT COUNT(*) FROM offers` returns 0 in production. `/discover`
therefore shows the empty state, and a signed-in user has nothing to complete. The `DEMO_OFFERS`
constant in `_worker.js` (four sample cards, 900-4,000 points) is never read by any route, so it has
never rendered - the demo-offer copy fix on 21 December was about code that could render, not a page
that was showing a false promise. Until a real offer provider is connected, the app can pay out points
from games and the daily bonus only, and there is no survey revenue behind them.

**The app serves no ads, on purpose.** `ADSTERRA_BANNER_KEY` was removed from the production project on
21 December and the banner code deleted from `_worker.js`, the same day the three marketing sites were
stripped. The network had served a gambling ad (MELBET) and fake browser-notification ads on
yallarussi. The deploy gate now fails if `bauval`, `atOptions` or `adsterra` reappears in `_worker.js`
or `game/*.html`. Ads come back only when Basel names the categories he is willing to run.

## Which gate runs on which path

Four paths upload something. A gate that lives inside one path is a gate the other paths walk past, and
that is how an ad unit stayed in the guides template and how the FAQ's JSON-LD question broke the site
copy gate unnoticed: the app-only runs skipped it every time.

Each gate is listed with **the function that calls it**. A gate called from "the code next to it" is a
gate the next path walks past; the caller is part of the gate.

| Gate | Called from | `deploy.sh` | `--skip-tests` | `DEPLOY_APP_ONLY=1` | `deploy.sh site` |
| --- | --- | --- | --- | --- | --- |
| commit is on `origin/main` | `require_pushed_commit`, called by the deploy flow and by the `site` case | yes | yes | yes | yes |
| `.dev.vars` is not in the tree | inline in the deploy flow, before `build_dist` | yes | yes | yes | n/a (ships no app files) |
| site copy gate (`site-check.mjs`) | `check_site_copy`, called by the deploy flow and by `deploy_site` | yes | yes | skipped, says so | yes |
| proofs name mapping | inline, next to the other app gates | yes | yes | yes | n/a |
| signup order | inline, next to the other app gates | yes | yes | yes | n/a |
| no ad network in the app | inline, next to the other app gates | yes | yes | yes | n/a |
| artifact verified before upload | `verify_artifact`, and `deploy_one` refuses an unverified directory | yes | yes | yes | yes |
| critical-path tests vs staging | inline, before the production upload | yes | **skipped with a reason** | yes | n/a |
| login-code caps on a preview build | inline, before the production upload | yes | **skipped with a reason** | yes | n/a |
| production smoke + commit match | `settle_commit` then `smoke.mjs`, both before the site ships | yes | yes | yes | n/a |
| no ad unit on any site page (`AD_EXPECT=none`) | `deploy_site` itself | yes | yes | n/a | yes |
| live verify, then byte-for-byte parity | `deploy_site` itself | yes | yes | n/a | yes |

Two rules keep this honest:

- **Every path that uploads calls `require_pushed_commit`.** Seven commits went live on 21 December that
  had never been pushed; the site was right and `main` still had the ad unit in the template.
- **The site copy gate has one home (`check_site_copy`) and every path that ships `site/` calls it.** It
  runs once per process, so the full deploy still fails it before touching staging.

`--skip-tests` is the only path that skips a gate on purpose, and it cannot do it quietly any more: it
refuses to run without `SKIP_REASON="why the suite cannot run"`, and it writes a `deploy_skipped_tests`
row into the production events table with the commit, the reason, the host and which gates it skipped.
Check for it in the daily pass:

```sql
SELECT created_at, meta FROM events WHERE name='deploy_skipped_tests' ORDER BY id DESC LIMIT 5;
```

It is kept rather than deleted on purpose. Removing it would not remove the need; it would move the
emergency fix to `wrangler pages deploy` by hand, which skips every gate in this table and leaves no
trace at all. A hatch that is visible and named is safer than a hole nobody wrote down.

`deploy.sh rollback` deliberately runs no gates: it is the emergency brake, and a brake that asks
questions is not a brake.

## Secrets and renewal

| Secret | Where | Renewal |
| --- | --- | --- |
| Cloudflare API token (D1 + Pages + Workers, one account) | vault `Cloudflare API token - mintkash reliability (D1+Pages+Workers)` | **expires 2027-03-20** |
| TheoremReach API key + secret (app 26329) | vault `TheoremReach API key - MintKash app 26329`; also in the app and the ops worker | rotate in the publisher dashboard, then update both |
| `ALERT_TOKEN` (worker access) | `npx wrangler secret put ALERT_TOKEN` in `ops/` | no expiry |
| Resend key | vault `Resend API key - yallarussi.com`; `RESEND_API_KEY` on the ops worker | no expiry |

**The token expires 2027-03-20.** When it does, deploys stop and the watcher keeps running (it uses
its own secrets) but you cannot deploy or read D1.

The token's permissions were extended on 2026-12-21 to **D1: Edit, Pages: Edit, Workers Scripts: Edit,
Workers R2 Storage: Edit, Account Analytics: Read**, on the whole account. It is the account's single
working token now: the deploy lane, the caps gate and the watcher all read it from the vault with
`tools vault write-file`. **Do not change its permissions without saying so first** - a quiet edit here
stops a deploy somewhere else.

**Check it a month before it expires, on 2027-02-20, not on the day:**

```bash
tools vault write-file --name 'Cloudflare API token - mintkash reliability (D1+Pages+Workers)' \
  --key password --return-channel app_chat --json
# read the path it prints inside the command, never print the value, delete the file afterwards:
curl -s -H "Authorization: Bearer $(cat PATH)" https://api.cloudflare.com/client/v4/user/tokens/verify \
  | jq -c '{success, status: .result.status, expires_on: .result.expires_on}'
```

A reminder for that date belongs in the calendar of whoever owns this after the reliability task ends;
the task agent that built this expires on 2026-12-21 and cannot carry it.

**R2 is not enabled on the account.** The token carries the permission, but the service itself is off:
`GET /accounts/:id/r2/buckets` answers "Please enable R2 through the Cloudflare Dashboard". Turning it on
is a plan-and-billing decision for Basel, not a technical step, so nothing here does it. Until then the
exam-paper mirror has no R2 home.

## What this cannot catch

- **A wrong number that everyone agrees on.** If TheoremReach records 12 conversions and we credit 12
  but each for the wrong amount, reconciliation sees 12 = 12. Amounts are only compared per day in
  aggregate (our EGP of points against their USD revenue), not per transaction.
- **A user who was silently not credited and whose completion never reached us at all.** If their
  postback never arrives, neither side has a row here. Only the TR report count catches that, one day
  later, as a negative difference.
- **Reversals that never arrive.** The endpoint is live and the webhook is switched on (App Details,
  Event Webhook URL = `https://app.mintkash.com/api/theoremreach/events`, set 2026-12-20). It is proven
  with correctly signed requests from outside and it rejects unsigned ones, but TheoremReach's own
  TEST button delivered nothing within a minute, so the first real reversal is the first end-to-end
  confirmation. Watch `tr_events` for the first row that is not ours.
- **A request blocked at Cloudflare's edge before the worker.** Bot protection answers some requests
  with error 1010 (it does for POSTs that arrive with no User-Agent at all). TheoremReach sends a
  User-Agent and reaches us, verified on 2026-12-20, but a WAF change could start rejecting postbacks
  without the app ever seeing them. Nothing here would show that as a rejection; it would appear one
  day later as a negative reconciliation difference.
- **Abuse.** Duplicate accounts, one person farming the wall, a stolen session. The app has per-device
  and per-IP caps and a wallet-per-account rule, but nothing here watches for a pattern across days.
- **Client-side breakage.** If a page's JavaScript fails, the server still answers 200. The checks see
  the response, not the rendered page.
- **A slow site.** Checks are pass/fail on status code; latency is recorded but not alerted on.
- **A slow trickle against the signup form.** The caps are counted and alerted on as a burst (see
  Alerts), but 20 refusals an hour every hour, from rotating addresses, stays under the threshold. A
  patient script is not something a count can see.
- **The watcher being wrong in the same way twice.** If the checks themselves are broken, they report
  healthy. The one guard is the daily email: no email means the reconciler did not run.
