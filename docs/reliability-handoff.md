# What lives in my head and not in the repo

Written 21 Dec 2026 by the reliability task before it closed. Everything here was learned by doing,
not by reading, and none of it is guessable from the code. If something here goes stale, correct it
in place rather than deleting it: a wrong fact with a date is easier to fix than a missing one.

## The environment

| Thing | Value |
|---|---|
| Cloudflare account | `8c551e84b4d76e31e0f0634dee2ad4a7` |
| Production D1 | `2002ee11-86be-43f3-ab7e-f4f9a6b18511` |
| Staging D1 | `afb5649f-80cd-48d5-9042-7deb9fd6fec1` |
| Caps/preview D1 | `94b36eb5-990d-4cfe-8720-27a4a27289b8` |
| Pages projects | `mintkash-app` (app.mintkash.com), `mintkash-staging`, `mintkash` (mintkash.com) |
| API token | vault login `Cloudflare API token - mintkash reliability (D1+Pages+Workers)` |

**The token** has Pages:Edit, D1:Edit, R2:Edit, Analytics:Read and expires 2027-03-20. It is a user
entry (`is_agent_entry: false`), so it survives the task that created it. R2 permission is present
but **R2 is not enabled on the account** ("Please enable R2 through the Cloudflare Dashboard") - that
needs a plan decision from the owner, not a token fix.

Fetch it with `tools vault write-file --name '<name>' --key password --return-channel app_chat --json`.
**The path it returns is in the workspace box**, not the tools box, and `curl` only exists in the
workspace box. `rm` the file in the same command that uses it.

## The schema, as it actually is

- The users table is **`users`**, not `accounts`. A watch that queries `accounts` gets
  `no such table` and looks like "nothing happened" instead of "the check is broken". This cost a
  real monitoring run before it was caught.
- `events(id, user_id, name, meta, created_at)`. The event name column is **`name`**, and `meta` is a
  JSON string: `json_extract(meta,'$.path')`, `'$.status'`, `'$.reason'`.
- `email_codes` stores **`sha256(code)` with no secret** - so a code row can be forged by hand. Do not:
  see the incident in `risks.md`. It is also why a code cannot be recovered from the database.
- `withdrawals.status` runs `review -> approved -> paid`, or `failed`. `review` is the human queue.
- `userStats().withdrawals` counts **every** withdrawal row whatever its status. The first-payout
  wallet rule deliberately does **not** use it (it counts `status='paid'`), but the **minimum** still
  does: a request in review still doubles the minimum to 100 EGP. That is a known, accepted wart.

## Cloudflare API traps, learned the hard way

1. **`GET /pages/projects/<name>` returns every secret as an empty string, and `PATCH` replaces the
   whole `env_vars` map.** Read-modify-write therefore **wipes every secret you did not resend**.
   `mintkash-staging` carries nine: `ADMIN_TOKEN, GAME_SECRET, PUSH_TOKEN, RESEND_API_KEY,
   SESSION_SECRET, TR_API_KEY, TR_SECRET_KEY, TURNSTILE_SECRET, VAPID_PRIVATE_KEY`. Never PATCH that
   project to change one variable. There is no per-variable endpoint for Pages.
2. **The dashboard's token list shows a token that is not the one you think.** `cfut...6e9e` is the
   yallarussi CI token (Pages only, D1 gives 403 `code 7403`, GraphQL `authorization denied`), not the
   reliability token. Always verify a token by reading a payload, never by an HTTP 200.
3. **`/assets/*` is served `immutable, max-age=31536000`.** Any asset change needs a new `?v=` or the
   edge serves the old bytes forever.
4. **Workers free plan is 100,000 requests/day, resets 00:00 UTC, and fails open.** A 404 with a body
   means the worker was bypassed, not that the page is missing.
5. `pagesFunctionsInvocationsAdaptiveGroups` is an estimate per script; the per-script cumulative
   total is the stable signal. `pages-worker--27152320-production` has been flat at **33,113** since
   that worker was removed - if it moves, something is routing to it again.

## Deploy

- `./deploy.sh` ships staging, runs the suite against it, then production **and** the marketing site.
- `./deploy.sh site` ships `site/` only and runs **no** app tests. That is the path for an ads-only
  change.
- `DEPLOY_APP_ONLY=1` deploys the app alone.
- `--skip-tests` **refuses to run without `SKIP_REASON`**. Keep that. A skipped gate with a written
  reason is worth ten times a skipped gate nobody mentions.
- The site copy gate fails the deploy if a page carries two ad units or is missing one it should have
  (`AD_EXPECT`). The excluded paths are `app,terms,privacy,contact,404.html` - an ad on a privacy page
  is a network-policy problem, not a revenue decision.
- `build.py` regenerates the guides from templates: anything added to the built output by hand is
  **dropped on the next build**. The ad unit lives in `FOOT` in the template for that reason.
- Staging and production run the **same commit**. If they disagree, the deploy stopped in the middle.

## Tests

| Suite | What it proves | Runs against |
|---|---|---|
| `tests/guards.mjs` | the refusals: forged credit, second account, payout skipping review, limits, aliases, first-payout wallet | local, in-process |
| `tests/critical.mjs` | the whole critical path | staging (or `serve-local`), **refuses production** |
| `tests/signup-order.mjs` | no account row without an accepted mail send | local |
| `tests/proofs-name.mjs` | a name is never shown in full on proofs | local |
| `tests/caps.mjs` | the D1 caps the worker reads | needs CAPS_URL + token |

`node tests/serve-local.mjs 8787` then
`BASE=http://127.0.0.1:8787 TR_SECRET_KEY=test-tr-secret ADMIN_TOKEN=test-admin-token node tests/critical.mjs`
runs the critical suite against the real worker with no staging and no secrets. This exists because
staging's `TR_SECRET_KEY` rotates and the vault entry holding it was deleted; the suite answers
`bad_hash` and looks like a product failure when it is a credential failure. **Check the suite's own
hint before believing a failure.**

## Ads, as of 21 Dec 2026

- **There is no `config/ads.json`.** The mintkash unit lives in `docs/guides/build.py` (`AD_SLOT` in
  `FOOT`) and in the committed pages under `site/`; the gate is `AD_EXPECT` in `deploy.sh`.
- **Adsterra's publisher dashboard has no category filter and no site-level blacklist.** Settings holds
  only account, password, API, notifications, sessions. Blocking is a written request to the account
  manager, nothing else.
- The dashboard key for **yallarussi.com's Banner 300x250 (unit 32965325) is
  `cdc55be282990331532c8097cbfca736`** - confirmed by opening GET CODE on that unit. So the key is
  registered on the right site; a unit that loads its script and renders a zero-height iframe is
  Adsterra not filling, not a mis-registered key.
- emtehanaty.com's banner key is `48ccd67ad2223a1a03cfc9fc9bf06224` (unit under site 6295627).
- Site IDs: yallarussi.com 6295200, emtehanaty.com 6295627, app.mintkash.com 6296022,
  mintkash.com 6298493, rossi-lel-shoghl.pages.dev 6293438, hacktrick00.blogspot.com 5791136.
- **AdSense is closed** (`pub-5886252271136608`, reason in `risks.md`) - do not file another appeal.
  Ezoic needs 250,000 monthly active users. `docs/ad-networks-egypt.md` has the rest with dates and
  `(unverified)` marks.

## Numbers as of 21 Dec 2026

One real account (the owner's, 19 Dec), two `qa` accounts, zero surveys, zero withdrawals, 218,493
Worker invocations in 7 days (~31k/day). The traffic is crawlers and scanners: 203 hits on `/` and 12
attempts on `/.env` paths in 24 hours, plus 9 postbacks rejected with `bad_hash`. **There is no usage
to compute CPM, retention or cost per user from. Say "not available", not a number.**
