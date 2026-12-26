#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export WRANGLER_SEND_METRICS=false WRANGLER_HIDE_BANNER=true
./showcase/build.sh
port=$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
export TRUMAN_TRACE_ORIGIN=http://127.0.0.1:$port
log=$(mktemp "$PWD/target/trace-server.XXXXXX")
web/node_modules/.bin/wrangler dev --config showcase/wrangler.jsonc --local --ip 127.0.0.1 --port "$port" >"$log" 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true; wait "$server" || true; rm -f "$log"' EXIT
for attempt in {1..120}; do
  if ! kill -0 "$server"; then cat "$log" >&2; exit 1; fi
  if curl -fs --max-time 1 "$TRUMAN_TRACE_ORIGIN/" >/dev/null; then break; fi
  sleep 0.25
done
curl -fsS --max-time 2 "$TRUMAN_TRACE_ORIGIN/" >/dev/null
node --test web/trace.test.mjs
