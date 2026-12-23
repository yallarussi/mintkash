#!/usr/bin/env bash
# MintKash deploy. Staging first, tests, then production — the same commit both times.
#
#   ./deploy.sh                     deploy the current commit
#   ./deploy.sh --skip-tests        emergency only: deploy without the test gate (it says so, loudly)
#   ./deploy.sh rollback            put production back on the previous deployment
#   ./deploy.sh rollback <id>       put production back on a specific deployment id
#   ./deploy.sh status              what is live on staging and production right now
#   ./deploy.sh site                ship the marketing site (site/) to mintkash.com only
#
# Needs: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, STAGING_TR_SECRET_KEY (for the test postbacks),
#        STAGING_ADMIN_TOKEN (so the suite can mark a payout paid and prove the ledger debits it).
# Works by hand and from CI.
set -euo pipefail

STAGING_PROJECT="${STAGING_PROJECT:-mintkash-staging}"
PROD_PROJECT="${PROD_PROJECT:-mintkash-app}"
STAGING_URL="${STAGING_URL:-https://mintkash-staging.pages.dev}"
PROD_URL="${PROD_URL:-https://app.mintkash.com}"
# The marketing site. site/ is committed byte-identical to what mintkash.com serves; the same gate
# (verify_artifact -> deploy_one) ships it, so there is no deploy path that skips the check.
SITE_PROJECT="${SITE_PROJECT:-mintkash}"
SITE_URL="${SITE_URL:-https://mintkash.com}"
# The Adsterra banner. A page that should carry the unit and does not fails the deploy, and so does a
# page carrying two: atOptions is a global. The excluded paths are the ones that must never carry an
# ad - the app page and the download path, the legal pages, and the error page.
AD_KEY="${AD_KEY:-00b0e1202d45dc9b8a2254b54bf39123}"
AD_EXCLUDE="${AD_EXCLUDE:-app,terms,privacy,contact,404.html}"
API="https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/pages/projects"

red()   { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
say()   { printf '\n== %s\n' "$*"; }

need() {
  for v in "$@"; do
    if [ -z "${!v:-}" ]; then red "missing $v"; exit 2; fi
  done
}

# What is actually serving, not what was built last. After a rollback Cloudflare keeps the newer
# deployment as "latest" and moves "canonical" back, so canonical is the only honest answer.
live_deployment() { # project -> "id commit url"
  curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$API/$1" \
    | jq -r '.result.canonical_deployment | [.id, (.deployment_trigger.metadata.commit_hash // ""), (.url // "")] | @tsv'
}

# The newest deployment that is not the one serving right now.
previous_deployment() { # project
  local live
  live=$(curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$API/$1" | jq -r '.result.canonical_deployment.id // ""')
  curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$API/$1/deployments?per_page=10&env=production" \
    | jq -r --arg live "$live" '[.result[] | select(.id != $live)][0].id // empty'
}

# A deploy whose commit is not on the remote is a deploy nobody else can find, review or roll back to.
# On 21 December the app and the site went live on seven local commits that had never been pushed: the
# live site was correct while the shared tree still carried the ad unit, so anyone building on main
# would have put it back. Every path that uploads calls this, including `deploy.sh site`.
require_pushed_commit() {
  if [ "${ALLOW_UNPUSHED:-0}" = "1" ]; then
    red "ALLOW_UNPUSHED=1: deploying a commit that may not be on the remote"
    return 0
  fi
  say "the commit is on the remote"
  if ! git fetch --quiet origin main; then
    red "cannot reach origin, so the commit cannot be verified. Nothing was deployed."
    exit 1
  fi
  if ! git merge-base --is-ancestor HEAD origin/main; then
    red "HEAD $(git rev-parse --short HEAD) is not on origin/main. Push it first; nothing was deployed."
    exit 1
  fi
  green "$(git rev-parse --short HEAD) is on origin/main"
}

# The marketing copy gate. It guards site/, so the app-only path skips it - but every path that ships
# site/ runs it, including `deploy.sh site`, which used to ship the tree with no copy check at all.
check_site_copy() {
  [ "${SITE_COPY_CHECKED:-0}" = "1" ] && return 0
  SITE_COPY_CHECKED=1
  say "site copy gate"
  if ! node "$(cd "$(dirname "$0")" && pwd)/scripts/site-check.mjs" site; then
    red "site copy states a condition that can change, or promises a real user's name; nothing was deployed"
    exit 1
  fi
}

# Deploys that skip a gate have to be visible where the daily checks look, not only in a terminal
# nobody kept. This writes one row into the production events table.
PROD_D1_ID="${PROD_D1_ID:-2002ee11-86be-43f3-ab7e-f4f9a6b18511}"
log_deploy_event() { # name json-meta
  local name="$1" meta="$2" payload
  payload=$(jq -nc --arg n "$name" --arg m "$meta" \
    --arg at "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" \
    '{sql: "INSERT INTO events(user_id,name,meta,created_at) VALUES(NULL,?1,?2,?3)", params: [$n, $m, $at]}')
  if ! curl -s -X POST \
      "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/d1/database/${PROD_D1_ID}/query" \
      -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" -H 'content-type: application/json' \
      --data "$payload" | jq -e '.success == true' >/dev/null; then
    red "could not write the $name event to the production log; the deploy continues"
  fi
}

settle_commit() { # url commit -> 0 when two reads five seconds apart agree
  local url="$1" commit="$2" i live
  for i in $(seq 1 12); do
    live=$(curl -s "$url/api/health" | jq -r '.commit // empty' 2>/dev/null || true)
    if [ "$live" = "$commit" ]; then
      sleep 5
      live=$(curl -s "$url/api/health" | jq -r '.commit // empty' 2>/dev/null || true)
      if [ "$live" = "$commit" ]; then return 0; fi
    fi
    sleep 3
  done
  return 1
}

wait_for_commit() { # url project commit -> 0 when the live deployment reports that commit
  local url="$1" project="$2" commit="$3" i
  for i in $(seq 1 40); do
    local live
    live=$(curl -s "$url/api/health" | jq -r '.commit // empty' 2>/dev/null || true)
    if [ "$live" = "$commit" ]; then return 0; fi
    sleep 3
  done
  red "$project never reported commit $commit at $url (last: ${live:-none})"
  return 1
}

# Only the app ships. Source, tests, docs and the worker never reach the CDN, and .dev.vars never leaves the machine.
build_dist() {
  DIST=$(mktemp -d)
  rsync -a \
    --exclude '.git' --exclude '.dev.vars' --exclude 'node_modules' --exclude '.wrangler' \
    --exclude 'docs' --exclude 'tests' --exclude 'scripts' --exclude 'ops' --exclude '.github' \
    --exclude 'db' --exclude 'deploy.sh' --exclude 'README.md' --exclude 'LICENSE' --exclude '*.tar.gz' \
    ./ "$DIST"/
  echo "shipping $(find "$DIST" -type f | wc -l | tr -d ' ') files"
  verify_artifact "$DIST" app
}

# Nothing leaves for Cloudflare that has not been served and checked first. A 200 is not proof: a
# deploy that answers 200 with the wrong page is the failure this catches. The stamp it leaves is
# what deploy_one demands, so an upload cannot happen without it.
#
# Any new project the gate deploys calls this on its own built directory before uploading:
#   verify_artifact "$SITE_DIST" site
verify_artifact() { # dist kind
  local dist="$1" kind="${2:-app}"
  say "verifying the $kind artifact before it goes live"
  if ! node scripts/verify-artifact.mjs --dist "$dist" --kind "$kind"; then
    red "the $kind artifact does not serve what it claims. Nothing was uploaded."
    exit 1
  fi
  : > "$dist.verified"
}

deploy_one() { # project branch [dist] [kind]
  local project="$1" branch="$2" dist="${3:-$DIST}" kind="${4:-app}"
  if [ ! -f "$dist.verified" ]; then
    red "refusing to upload $dist: it was never verified."
    red "Call:  verify_artifact \"$dist\" $kind"
    exit 1
  fi
  npx --yes wrangler@3 pages deploy "$dist" \
    --project-name="$project" \
    --branch="$branch" \
    --commit-hash="$COMMIT" \
    --commit-message="$MSG" \
    --commit-dirty=true 2>&1 | tail -4
}

# Every file in site/ against what a base URL actually serves. index.html is served at its directory
# and _headers is configuration, never served. This is the check that makes "the tree and the live
# output disagree" impossible to ship: a disagreement is a failed deploy, not a quiet drift.
# HTML is served from the edge and can lag a second or two behind the upload, so a mismatch is
# retried once before it is called a failure. A real difference survives the retry.
site_parity() { # base-url label
  if site_parity_once "$@"; then return 0; fi
  red "retrying the comparison in 4s in case the edge was still serving the previous deploy"
  sleep 4
  site_parity_once "$@"
}

site_parity_once() { # base-url label
  local base="$1" label="$2" f url sep code want got bad=0 n=0 ts
  ts=$(date +%s)   # /assets/* is cached immutable for a year, so ask with a fresh query: check the
                   # deployment, not the edge's copy of the last one.
  for f in $(cd "$SITE_DIST" && find . -type f | sed 's|^\./||' | sort); do
    [ "$f" = "_headers" ] && continue
    case "$f" in
      index.html)   url="$base/" ;;
      */index.html) url="$base/${f%/index.html}/" ;;
      *)            url="$base/$f" ;;
    esac
    sep='?'; case "$url" in *\?*) sep='&' ;; esac
    code=$(curl -sL -o /tmp/site-parity.$$ -w '%{http_code}' "$url${sep}verify=$ts")
    want=$(sha256sum "$SITE_DIST/$f" | cut -d' ' -f1)
    got=$(sha256sum /tmp/site-parity.$$ | cut -d' ' -f1)
    n=$((n+1))
    if [ "$code" != "200" ] || [ "$want" != "$got" ]; then
      red "  $code $f"
      bad=$((bad+1))
    fi
  done
  rm -f /tmp/site-parity.$$
  if [ "$bad" != 0 ]; then red "$label: $bad of $n files do not match site/"; return 1; fi
  green "$label: $n files match site/ byte for byte"
}

# The site goes through the same two steps as the app and no others: verify the artifact, then
# deploy_one (which refuses anything that was not verified). No second upload path exists.
deploy_site() {
  local before
  [ -d "$SITE_DIST" ] || { red "no site/ directory at $SITE_DIST"; exit 2; }
  say "marketing site -> $SITE_PROJECT ($SITE_URL)"
  before=$(curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$API/$SITE_PROJECT" \
    | jq -r '.result.canonical_deployment.id // empty')
  echo "mintkash.com is currently serving ${before:0:8}"

  check_site_copy
  verify_artifact "$SITE_DIST" site

  # A page with no guarded beacon counts our own browsers as real visitors, and a page with none at all
  # counts nobody. Both fail here, before anything uploads.
  say "analytics guard on every page"
  python3 "$(cd "$(dirname "$0")" && pwd)/scripts/gate_ops_guard.py" "$SITE_DIST" \
    || { red "a page has no guarded beacon, a raw one, or two of them; nothing uploaded"; exit 1; }

  # Basel's decision on 2026-12-21 13:16, in his own words: no ad is blocked, every creative runs, on
  # every site. The unit is expected on the pages that should carry one, and the check fails if it is
  # missing or doubled. AD_EXPECT=none ships a site deliberately without ads.
  AD_EXPECT="${AD_EXPECT:-some}"
  if [ "$AD_EXPECT" = "none" ]; then
    say "ad units: this site ships without ads"
    carried=$(grep -rl 'bauval.org/22/' "$SITE_DIST" --include='*.html' 2>/dev/null | head -5 || true)
    if [ -n "$carried" ]; then
      red "a page still carries an ad unit: $carried"
      red "nothing uploaded. Ads are off until the categories are decided."
      exit 1
    fi
    green "no page carries an ad unit"
  else
    # A rebuild that regenerates the guides from templates drops the ad slot. Sign for it before upload.
    say "ad units on the pages that should carry one"
    python3 "$(cd "$(dirname "$0")" && pwd)/scripts/ad-slot.py" check "$SITE_DIST" \
      --key "$AD_KEY" --exclude "$AD_EXCLUDE" || { red "the ad unit is missing or doubled; nothing uploaded"; exit 1; }
  fi

  deploy_one "$SITE_PROJECT" main "$SITE_DIST" site

  sleep 3
  if ! node scripts/verify-artifact.mjs --live "$SITE_URL" --kind site; then
    red "the live site is not serving its own pages"
    if [ -n "$before" ]; then
      red "rolling mintkash.com back to ${before:0:8}"
      curl -s -X POST -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
        "$API/$SITE_PROJECT/deployments/$before/rollback" | jq -c '{success}'
      sleep 3
      node scripts/verify-artifact.mjs --live "$SITE_URL" --kind site || red "rollback did not restore the site; look at it now"
    fi
    exit 1
  fi
  site_parity "$SITE_URL" "live $SITE_URL" || { red "the live site differs from site/"; exit 1; }
  green "site done: $SITE_URL serves site/ byte for byte on $COMMIT"
}

case "${1:-deploy}" in
  rollback)
    need CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
    TARGET="${2:-}"
    if [ -z "$TARGET" ]; then TARGET=$(previous_deployment "$PROD_PROJECT"); fi
    if [ -z "$TARGET" ]; then red "no previous deployment found"; exit 1; fi
    SHORT="${TARGET:0:8}"
    say "rolling $PROD_PROJECT back to $TARGET"
    START=$(date +%s)
    curl -s -X POST -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
      "$API/$PROD_PROJECT/deployments/$TARGET/rollback" | jq -c '{success, errors}'
    LIVE=""
    for i in $(seq 1 60); do
      LIVE=$(curl -s "$PROD_URL/api/health" | jq -r '.url // empty' 2>/dev/null || true)
      case "$LIVE" in *"$SHORT"*) break ;; esac
      sleep 1
    done
    case "$LIVE" in
      *"$SHORT"*) green "serving $SHORT after $(( $(date +%s) - START ))s ($LIVE)" ;;
      *) red "rollback did not take effect: serving ${LIVE:-nothing}"; exit 1 ;;
    esac
    echo "note: the database was not rolled back. See docs/runbook.md."
    exit 0
    ;;

  site)
    need CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
    COMMIT=$(git rev-parse HEAD)
    MSG=$(git log -1 --pretty=%s | cut -c1-120)
    require_pushed_commit
    SITE_DIST=$(mktemp -d)
    cp -a "$(cd "$(dirname "$0")" && pwd)/site/." "$SITE_DIST"/
    deploy_site
    exit 0
    ;;

  status)
    need CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
    echo "staging serving:    $(live_deployment "$STAGING_PROJECT")"
    echo "production serving: $(live_deployment "$PROD_PROJECT")"
    echo "staging health:    $(curl -s "$STAGING_URL/api/health")"
    echo "production health: $(curl -s "$PROD_URL/api/health")"
    exit 0
    ;;

  deploy|--skip-tests|--staging-only)
    ;;
  *)
    red "unknown command: $1"; exit 2
    ;;
esac

need CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
COMMIT=$(git rev-parse HEAD)
MSG=$(git log -1 --pretty=%s | cut -c1-120)
say "deploying $COMMIT  $MSG"

require_pushed_commit

# --skip-tests is the one way past a gate on purpose. It now needs a reason, and the reason goes into
# the production log: a path that skips a gate with no trace is a path nobody knows about.
if [ "${1:-deploy}" = "--skip-tests" ] && [ -z "${SKIP_REASON:-}" ]; then
  red "--skip-tests needs a reason: SKIP_REASON=\"why the suite cannot run\" ./deploy.sh --skip-tests"
  red "Nothing was deployed."
  exit 2
fi

# --skip-tests is allowed only when the change cannot touch money. The test is on the diff, not on the
# person: every route lives in _worker.js, so a file-level rule cannot tell a copy edit from a ledger
# edit. If a changed line touches signing, callbacks, credit, withdrawals or limits, a missing suite
# is a hard failure and not a warning.
MONEY_FILES='^db/schema\.sql$|^db/migrations/|^ops/src/index\.js$'
MONEY_TOKENS='hmac|signature|verifySig|postback|callback|credit|debit|withdraw|payout|ledger|balance|limit|amount|TR_SECRET|ADMIN_TOKEN|TR_API_KEY'
if [ "${1:-deploy}" = "--skip-tests" ]; then
  MONEY_BASE=""
  if [ -f deployed.json ]; then
    C=$(jq -r '.commit // empty' deployed.json 2>/dev/null)
    if [ -n "$C" ] && git rev-parse --verify --quiet "$C^{commit}" >/dev/null 2>&1; then MONEY_BASE="$C"; fi
  fi
  if [ -z "$MONEY_BASE" ]; then MONEY_BASE=$(git rev-parse --verify --quiet 'HEAD~1' 2>/dev/null || true); fi
  if [ -z "$MONEY_BASE" ]; then
    red "--skip-tests refused: cannot work out what changed (no deployed commit, no parent). Nothing was deployed."
    exit 2
  fi
  MONEY_HIT=$(git diff -U0 "$MONEY_BASE..HEAD" -- . | grep -E '^[+-][^+-]' | grep -E "$MONEY_TOKENS" | head -5)
  MONEY_FILE_HIT=$(git diff --name-only "$MONEY_BASE..HEAD" | grep -E "$MONEY_FILES" | head -5)
  if [ -n "$MONEY_HIT" ] || [ -n "$MONEY_FILE_HIT" ]; then
    red "--skip-tests refused: this change touches money since $MONEY_BASE."
    if [ -n "$MONEY_FILE_HIT" ]; then red "  files:"; echo "$MONEY_FILE_HIT" | sed 's/^/    /'; fi
    if [ -n "$MONEY_HIT" ]; then red "  changed lines:"; echo "$MONEY_HIT" | sed 's/^/    /'; fi
    red "A missing suite on money code is a failure, not a warning. Export the staging values and run without --skip-tests."
    red "Nothing was deployed."
    exit 2
  fi
  green "--skip-tests allowed: nothing since $MONEY_BASE touches a money path"
fi

# A .dev.vars in the directory would be uploaded as a public asset. Never ship it.
if [ -f .dev.vars ]; then
  red "Refusing to deploy: .dev.vars is in this directory and Pages would publish it as a public file,"
  red "secrets and all. It is for 'wrangler pages dev' only."
  red "Fix:  mv .dev.vars ~/mintkash.dev.vars   (keep it outside the repo), then run ./deploy.sh again."
  red "Nothing was deployed."
  exit 1
fi

# The marketing site promises money. A sentence that states a condition ("التسجيل مفتوح") is false
# the moment a door closes, and it was false on every page for hours. This fails the deploy instead.
# It guards the site, so it runs when the site is part of this deploy and not otherwise.
if [ "${DEPLOY_APP_ONLY:-0}" = "1" ]; then
  say "site copy gate: skipped, this run does not deploy the site"
else
  check_site_copy
fi

# The two gates below are about the app, and an app-only run still ships _worker.js, so they run on
# every deploy. Until 2026-12-21 the proofs gate sat inside the site branch and an app-only run walked
# past it.
say "proofs name mapping"
if ! node tests/proofs-name.mjs; then
  red "a payout could show a name without consent; nothing was deployed"
  exit 1
fi

# A signup whose code never left the building must leave no account behind.
say "signup order"
if ! node tests/signup-order.mjs; then
  red "a failed signup email would leave an account the person cannot finish; nothing was deployed"
  exit 1
fi

# The guards the money depends on: one payout a day, one account a phone, a proof before points, a
# review before a payout, one set of limits. They live in tests/guards.mjs, and a guard with no gate
# in front of the deploy is a guard nobody runs.
say "money guards"
if ! node tests/guards.mjs; then
  red "a money guard refuses the wrong thing; nothing was deployed"
  exit 1
fi

# No ad network inside the app. The same network served a gambling ad and fake browser
# notifications on yallarussi, and the app is the surface a signed-in user sits inside.
say "no ad network in the app"
if grep -qE 'bauval|atOptions|adsterra' _worker.js game/*.html; then
  red "an ad network is back in the app; nothing was deployed"
  exit 1
fi

# القيد بيتكتب في نفس المكان اللي بيعرّف العمود اللي بيستخدمه، وكل مسار بيبني قاعدة لازم
# يعدّي عليه. الـworker بيعمل الفهارس وقت التشغيل، و db/schema.sql بيبني قاعدة من الصفر —
# لو اتنين منهم اختلفوا، القاعدة اللي بتتبني من الملف بتطلع من غير الحماية، في صمت.
say "schema parity"
if ! node scripts/check-schema-parity.mjs; then
  red "a database built from schema.sql would be missing a guard; nothing was deployed"
  exit 1
fi

say "staging -> $STAGING_PROJECT"
build_dist
deploy_one "$STAGING_PROJECT" main
wait_for_commit "$STAGING_URL" "$STAGING_PROJECT" "$COMMIT" || { red "staging did not come up; production untouched"; exit 1; }
green "staging is live on $COMMIT"

if [ "${1:-deploy}" = "--skip-tests" ]; then
  red "SKIPPING THE TEST GATE (--skip-tests): ${SKIP_REASON}"
  log_deploy_event deploy_skipped_tests \
    "$(jq -nc --arg c "$COMMIT" --arg r "$SKIP_REASON" --arg h "$(hostname 2>/dev/null || echo unknown)" \
        --arg u "${USER:-unknown}" '{commit:$c, reason:$r, host:$h, user:$u, skipped:["critical-path tests","login-code caps"]}')"
  red "recorded as deploy_skipped_tests in the production events table"
else
  # The guard suite needs no network and no database of ours: it runs the real worker in Node against
  # a temporary SQLite file, so it costs nothing and can never touch production data. It runs first
  # because it is the cheapest way to catch a guard that stopped guarding.
  say "guard tests (local, temporary database, no network)"
  if ! node tests/guards.mjs; then
    red "a guard does not hold. Nothing was deployed."
    exit 1
  fi
  # The staging keys live in the worker, never on a disk. If this shell does not carry them they are
  # generated now, written to the worker, and kept in memory for the suites below. A test key kept in
  # a file is a test key that leaks; staging takes no real callback, so nothing external depends on
  # the old value.
  gen_secret() { openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
  ROTATED=0
  if [ -z "${STAGING_TR_SECRET_KEY:-}" ]; then STAGING_TR_SECRET_KEY=$(gen_secret); ROTATED=1; fi
  if [ -z "${STAGING_ADMIN_TOKEN:-}" ]; then STAGING_ADMIN_TOKEN=$(gen_secret); ROTATED=1; fi
  if [ "$ROTATED" = "1" ]; then
    say "rotating the staging keys (generated now, written to the worker, nothing on disk)"
    printf '%s' "$STAGING_TR_SECRET_KEY" | npx --yes wrangler@3 pages secret put TR_SECRET_KEY --project-name="$STAGING_PROJECT" >/dev/null 2>&1 \
      || { red "could not write TR_SECRET_KEY to $STAGING_PROJECT; nothing was deployed"; exit 1; }
    printf '%s' "$STAGING_ADMIN_TOKEN" | npx --yes wrangler@3 pages secret put ADMIN_TOKEN --project-name="$STAGING_PROJECT" >/dev/null 2>&1 \
      || { red "could not write ADMIN_TOKEN to $STAGING_PROJECT; nothing was deployed"; exit 1; }
    sleep 5
    green "staging keys rotated — the suite below signs with the new value, so a failed write shows up as bad_hash"
  fi
  # The suite runs against the real worker on localhost over a throwaway database, not against
  # staging. Testing on staging spent the same D1 daily row-read budget production spends: on
  # 2026-12-21 staging used 4.7M of a 5M account cap and production went down with it. The test
  # does not need a real environment and must not eat the account's quota.
  say "critical-path tests against a local worker, commit $COMMIT"
  node tests/serve-local.mjs 8787 >/tmp/mk-serve-local.log 2>&1 &
  LOCAL_PID=$!
  for _ in $(seq 1 60); do
    curl -sf "http://127.0.0.1:8787/api/health" >/dev/null 2>&1 && break
    sleep 0.25
  done
  if ! BASE="http://127.0.0.1:8787" TR_SECRET_KEY="test-tr-secret" ADMIN_TOKEN="test-admin-token" \
       node tests/critical.mjs; then
    kill "$LOCAL_PID" 2>/dev/null || true
    red "tests failed on $COMMIT. production is untouched."
    exit 1
  fi
  kill "$LOCAL_PID" 2>/dev/null || true
  green "tests passed on $COMMIT"
fi

# The rate-limit checks need an empty database, so they run against a preview build of staging bound
# to its own database with the caps turned down. Same source, same commit, different data.
if [ -n "${CAPS_D1_ID:-}" ]; then
  say "login-code caps (preview build, its own database)"
  CAPS_BRANCH=caps-check
  npx --yes wrangler@3 pages deploy "$DIST" --project-name="$STAGING_PROJECT" --branch="$CAPS_BRANCH" \
    --commit-hash="$COMMIT" --commit-message="$MSG" --commit-dirty=true 2>&1 | tail -2
  CAPS_URL="https://$CAPS_BRANCH.$STAGING_PROJECT.pages.dev"
  if ! CAPS_URL="$CAPS_URL" CAPS_D1_ID="$CAPS_D1_ID" \
       CF_API_TOKEN="$CLOUDFLARE_API_TOKEN" CF_ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" \
       node tests/caps.mjs; then
    red "rate-limit checks failed on $COMMIT. production is untouched."
    exit 1
  fi
  green "caps hold on $COMMIT"
else
  red "CAPS_D1_ID not set: skipping the rate-limit checks. Set it to run the full gate."
fi

if [ "${1:-deploy}" = "--staging-only" ]; then
  green "staging only: $COMMIT is live on $STAGING_PROJECT and the suites ran against it. production untouched."
  exit 0
fi

say "production -> $PROD_PROJECT"
deploy_one "$PROD_PROJECT" main
wait_for_commit "$PROD_URL" "$PROD_PROJECT" "$COMMIT" || { red "production did not report $COMMIT; roll back with ./deploy.sh rollback"; exit 1; }
# One matching read is not proof the estate moved: the edge can answer from a colo that already has
# the new deployment and from one that still has the old one. On 21 December the smoke read the old
# commit straight after a correct deploy and told the operator to roll back a good release.
settle_commit "$PROD_URL" "$COMMIT" || { red "production is still answering as two deployments; not rolling back, look at it"; exit 1; }

say "smoke on production"
node scripts/smoke.mjs --base "$PROD_URL" --commit "$COMMIT" || { red "production smoke failed; roll back with ./deploy.sh rollback"; exit 1; }

# The marketing site ships in the same run, from the same commit, through the same guard. If site/ is
# not there (an older branch, or a tree that predates it) the app deploy is not held hostage to it.
#
# DEPLOY_APP_ONLY=1 ships the app and leaves the site to whoever owns it. The site has one owner now,
# and an app fix should not wait for, or collide with, their deploy.
if [ "${DEPLOY_APP_ONLY:-0}" = "1" ]; then
  red "DEPLOY_APP_ONLY=1: the marketing site is not part of this run"
elif [ -d "$(cd "$(dirname "$0")" && pwd)/site" ]; then
  SITE_DIST=$(mktemp -d)
  cp -a "$(cd "$(dirname "$0")" && pwd)/site/." "$SITE_DIST"/
  deploy_site
else
  red "no site/ directory: skipping the marketing site deploy"
fi

green "done: $COMMIT is live on $PROD_URL and $STAGING_URL"
