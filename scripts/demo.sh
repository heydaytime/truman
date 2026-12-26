#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"
if [[ ${1:-} == --prebuilt ]]; then ./truman verify; else ./truman build; fi
cargo build --release --locked -p truman-host
cargo build --release --locked -p truman-playground
export LOCAL_SESSION
LOCAL_SESSION=$(openssl rand -hex 32)
TRUMAN_TOKEN=$LOCAL_SESSION target/release/truman-host dist &
host=$!
trap 'kill "$host" 2>/dev/null || true' EXIT
for attempt in {1..100}; do
  kill -0 "$host"
  if curl -fs http://127.0.0.1:8788/health >/dev/null; then break; fi
  sleep 0.1
done
kill -0 "$host"
curl -fs http://127.0.0.1:8788/health >/dev/null
target/release/truman-playground
