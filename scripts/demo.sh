#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"
package=dist
if [[ ${1:-} == --prebuilt && $# -le 2 ]]; then
  package=${2:-dist}
  ./truman verify "$package"
elif [[ $# == 0 && -z ${TRUMAN_RELEASE_PUBLIC_KEY+x} ]]; then
  ./truman build
else
  echo "Use ./truman demo --prebuilt [package-directory] with a signed release and a pinned key" >&2
  exit 2
fi
cargo build --release --locked -p truman-host -p truman-playground
export LOCAL_SESSION
LOCAL_SESSION=$(openssl rand -hex 32)
TRUMAN_TOKEN=$LOCAL_SESSION target/release/truman-host "$package" &
host=$!
trap 'kill "$host" 2>/dev/null || true' EXIT
for attempt in {1..100}; do
  kill -0 "$host"
  if curl -fs http://127.0.0.1:8788/health >/dev/null; then break; fi
  sleep 0.1
done
kill -0 "$host"
curl -fs http://127.0.0.1:8788/health >/dev/null
target/release/truman-playground "$package"
