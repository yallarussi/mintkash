# MintKash reliability runbook

Everything here is built, deployed and tested as of 2026-12-20. If you are reading this because
something broke, jump to [Alerts](#alerts) or [Rollback](#rollback).

## Money leaves the balance when it is paid, not when it is requested

A payout is "open" from the moment the user asks until a human pays it or it fails, and `available` is
`total - open`. That means a requested payout stops being spendable immediately, and a **paid** payout
writes one ledger row: `delta = -amount`, `kind = 'withdraw'`, `ref = 'wd:<withdrawal id>'`, in the same
batch as the status change. The ref is keyed on the withdrawal id rather than the human-typed reference,
and a partial unique index on `ledger.ref where kind='withdraw'` makes it idempotent, so a double click in
`/admin` cannot debit twice.

This was missing until 2026-12-20. Without it a user who was paid saw the full balance come back and could
request the same money again every 24 hours until the monthly cap, the ledger could not explain a payout,
`outstandingPiasters` overstated the liability by everything ever paid, and a reversal after a payout
clawed back from money that had already left. If you ever see a `paid` withdrawal with no matching
`withdraw` ledger row, that is the bug coming back.

The gate needs `STAGING_ADMIN_TOKEN` to prove this: it marks a payout paid the way a human does, checks
that total and available both fall by the amount, clicks a second time and checks nothing moves.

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
| Site | `mintkash` → https://mintkash.com | Static marketing site |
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
count. The app writes a `code_refused` event at each of the two cap returns in `_worker.js`, with the
reason (`account_cap` or `ip_cap`), the network and the count that tripped it. `runWatch()` counts those
over the last hour and says one line when the total reaches 25. The threshold is set so that a person who
mistypes their number twice never reaches it: their own account cap is 6 an hour and the 60-second rule
catches the rest. A script reaches 25 in under a minute.

### Banned stops earning. Flagged does not.

`users.status = 'banned'` (set only by a TheoremReach ban event) blocks survey credits and withdrawal
requests. `users.status = 'flagged'` is set by our own reversal logic when a clawback could not be
taken in full, on a user who may be entirely innocent, so a flagged account **keeps earning** and stays
visible in the alerts digest for a human to look at. Do not "fix" this by blocking flagged accounts:
cutting off someone's income because a survey panel reversed a completion would be worse than the abuse
it is meant to prevent.

## Signing in, and getting back in

One rule holds the whole thing up: **the login code always goes to the email on the account, never to
an email the caller typed.** Possession of that address is the proof of identity; nothing in the request
can redirect where the proof is sent.

What `/signup` does with the email and phone it is given:

| What they typed | What happens |
| --- | --- |
| email on account A, phone on account A | code to A's email, verify form |
| email on account A, phone on another account B | **409**. A real conflict: one phone behind many accounts is the shape of fraud |
| email on account A, phone on no account (a mistyped digit) | code to A's email, verify form. No lockout |
| email on no account, phone on account A | code to A's email, and a page naming it **masked** (`a***@example.com`) with no form. They recognise it, retype it, and the same code works |
| neither on an account | a new account |

Rate limits on code sends: one per account per 60 seconds, then 6 per account per hour and 12 per
network per hour (`CODE_PER_ACCOUNT_HOUR`, `CODE_PER_IP_HOUR`; staging raises both). The flow can be
used to learn whether an address or number is registered — that is accepted — but not ten thousand
times an hour.

**Sign-up is open to everyone, by default, from 2026-12-20.** Closing it is an explicit act: set
`SIGNUP_CLOSED=1` and only the allowlist (`SIGNUP_ALLOWLIST`, Basel's address by default) gets through,
so accounts can still be made while the door is shut. The old `SIGNUP_OPEN` flag is retired and the code
ignores it: a door that closes because someone forgot a variable is worse than one that stays open.
A value left behind in the Pages project is inert.

What stands between a bot and a lot of free points, in order, with the production values:

| Guard | Production | What it does |
| --- | --- | --- |
| Cloudflare Turnstile | `TURNSTILE_ENFORCE=1` with a real secret | Every signup needs a human-check token; a scripted POST without one is refused |
| Code sends per account | 6 an hour, 60 seconds between sends | One address cannot be probed at scale |
| Code sends per network | 12 an hour | One machine cannot register accounts in bulk |
| Accounts per device | 2, cookie-based | The same phone browser cannot farm accounts |
| Accounts per network | 5 in 24 hours | The same connection cannot create a farm |
| `code_refused` burst alert | 25 refusals an hour | Emails once an hour when the caps fire at a rate a person cannot reach |

## Deploying

```bash
export CLOUDFLARE_API_TOKEN=...        # the token in the vault: "Cloudflare API token - mintkash reliability"
export CLOUDFLARE_ACCOUNT_ID=8c551e84b4d76e31e0f0634dee2ad4a7
export STAGING_TR_SECRET_KEY=...       # the staging TheoremReach secret, for the test postbacks
./deploy.sh
```

What it enforces:

1. Refuses to deploy if `.dev.vars` is in the directory (it would be published as a public asset).
2. Ships only the app: `.git`, `docs/`, `tests/`, `scripts/`, `ops/`, `db/` and `.dev.vars` never reach the CDN.
3. Deploys to staging and waits until `/api/health` on staging reports **this exact commit**.
4. Runs the 40 critical-path checks against staging. Any failure stops there; production is untouched.
5. Deploys the same commit to production and waits until production reports it.
6. Runs the read-only smoke against production.

The commit in `/api/health` is Cloudflare's own `CF_PAGES_COMMIT_SHA` for the deployment, so it is
evidence, not a label the script writes. `./deploy.sh status` shows both sides.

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
- Deliberately different from production, and only for testing: `PAYOUTS_OPEN=1`,
  `SURVEY_WALL_OPEN=1`, `DEV_SHOW_CODE=1` (the login code is printed on the page), `TURNSTILE_SECRET`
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

## Secrets and renewal

| Secret | Where | Renewal |
| --- | --- | --- |
| Cloudflare API token (D1 + Pages + Workers, one account) | vault `Cloudflare API token - mintkash reliability (D1+Pages+Workers)` | **expires 2027-03-20** |
| TheoremReach API key + secret (app 26329) | vault `TheoremReach API key - MintKash app 26329`; also in the app and the ops worker | rotate in the publisher dashboard, then update both |
| `ALERT_TOKEN` (worker access) | `npx wrangler secret put ALERT_TOKEN` in `ops/` | no expiry |
| Resend key | vault `Resend API key - yallarussi.com`; `RESEND_API_KEY` on the ops worker | no expiry |

**The token expires 2027-03-20.** When it does, deploys stop and the watcher keeps running (it uses
its own secrets) but you cannot deploy or read D1. Put a reminder in the calendar for 2027-03-01.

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
