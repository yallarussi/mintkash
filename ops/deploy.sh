#!/usr/bin/env bash
# mintkash-ops worker deploy.
#
# The harness is a gate here, not a suggestion. It runs the real worker against a fake D1 that
# refuses queries the way the account did on 21 December, and records the mail instead of sending
# it: twelve failing passes in an hour must produce one email, a watcher that cannot write its own
# row must still email, and a healthy pass after an outage must send one recovery and then stop.
#
# A test nobody runs is not a test. Nothing ships if it fails.
#
# Usage: bash ops/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== gate: ops harness"
node tests/ops-harness.mjs || { echo "STOP: tests/ops-harness.mjs failed. Nothing was deployed."; exit 1; }

echo "== deploy"
npx --yes wrangler@4 deploy --config ops/wrangler.toml
echo DONE
