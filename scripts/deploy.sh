#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
: "${TRUMAN_TOKEN:?set a server-only TRUMAN_TOKEN for this Worker}"
if [[ ${1:-} == --prebuilt ]]; then ./truman verify; else ./truman build "$@"; fi
config=cloudflare/wrangler.jsonc
wrangler=web/node_modules/.bin/wrangler
"$wrangler" deploy --config "$config"
printf '%s' "$TRUMAN_TOKEN" | "$wrangler" secret put TRUMAN_TOKEN --config "$config"
