#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
: "${TRUMAN_TOKEN:?set a server-only TRUMAN_TOKEN for this Worker}"
case "${1:-}" in
  --prebuilt)
    [[ $# == 1 ]] || { echo "usage: ./truman deploy --prebuilt" >&2; exit 2; } ;;
  *)
    if [[ -n ${TRUMAN_RELEASE_PUBLIC_KEY+x} ]]; then
      echo "A release key is configured. Sign the build and deploy --prebuilt." >&2
      exit 2
    fi
    ./truman build "$@" ;;
esac

# Verify the exact files Wrangler will read, even if a new local build replaces dist.
mkdir -p target
snapshot=$(mktemp -d "$PWD/target/truman-deploy.XXXXXX")
trap 'rm -rf "$snapshot"' EXIT
cp -RP dist "$snapshot/dist"
mkdir "$snapshot/cloudflare" "$snapshot/web"
cp cloudflare/index.mjs cloudflare/wrangler.jsonc "$snapshot/cloudflare/"
cp web/abi.mjs "$snapshot/web/"
./truman verify "$snapshot/dist"
config="$snapshot/cloudflare/wrangler.jsonc"
wrangler=web/node_modules/.bin/wrangler
"$wrangler" deploy --config "$config"
printf '%s' "$TRUMAN_TOKEN" | "$wrangler" secret put TRUMAN_TOKEN --config "$config"
