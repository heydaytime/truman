#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $# == 0 ]] || { echo "usage: ./truman test" >&2; exit 2; }

# Chromium reports navigator.onLine=false with only loopback, even after
# setOffline(false). A dummy NIC has no peer, gateway or route to the host.
network='
  /usr/sbin/ip link set lo up
  /usr/sbin/ip link add offline0 type dummy
  /usr/sbin/ip addr add 192.0.2.1/32 dev offline0
  /usr/sbin/ip link set offline0 up
  exec "$@"
'
# Hosted Ubuntu restricts user namespaces. Drop root before executing repository code.
if [[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
  isolate=(sudo -n /usr/bin/unshare --net /bin/sh -ec "$network" sh
    /usr/bin/setpriv --reuid="$(id -u)" --regid="$(id -g)" --init-groups --no-new-privs)
else
  isolate=(unshare -Urn /bin/sh -ec "$network" sh)
fi

exec "${isolate[@]}" /usr/bin/env -i \
  PATH="$HOME/.cargo/bin:$PATH" LC_ALL=C.UTF-8 CI=true \
  RUSTUP_HOME="$HOME/.rustup" CARGO_HOME="$HOME/.cargo" CARGO_NET_OFFLINE=true \
  PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright" \
  npm_config_offline=true npm_config_update_notifier=false \
  WRANGLER_SEND_METRICS=false CLOUDFLARE_CF_FETCH_ENABLED=false \
  CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false \
  /bin/bash -euo pipefail <<'SUITE'
# The catalog and Box SDK builds replace shared directories in this checkout.
mkdir -p target
exec 9>target/truman-test.lock
flock -n 9 || { echo "Another ./truman test is using this checkout" >&2; exit 1; }

# Wrangler reads .dev.vars beside its config even when dotenv is disabled.
if [[ -e cloudflare/.dev.vars ]]; then
  echo "Remove cloudflare/.dev.vars or test in a clean checkout" >&2
  exit 1
fi
scratch=$(mktemp -d "$PWD/target/truman-test.XXXXXX")
services=()
cleanup() {
  if (( ${#services[@]} )); then
    kill "${services[@]}" 2>/dev/null || true
    wait "${services[@]}" || true
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT
export HOME="$scratch"

node boxes/vendor/quickjs/verify.mjs
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
cargo test --locked -p truman-gateway --test http redis_replication_and_restart -- --ignored --exact
scripts/test-package.sh
./truman build
python3 -B scripts/test-handoff.py
cargo build --locked -p truman-cli -p truman-box -p truman-host -p truman-gateway -p truman-playground
npm test --prefix boxes
node --test crates/box/tests/interop.mjs
cargo test --locked --manifest-path demos/vector/Cargo.toml
npm test --prefix web
cargo test --locked --manifest-path mobile/Cargo.toml --tests

# Sign a standalone copy with a fresh key. Leave the development catalog unsigned.
(
  mkdir -p "$scratch/smoke/bin"
  cp -R dist "$scratch/smoke/"
  cp target/debug/{truman,truman-host,truman-gateway,truman-box} "$scratch/smoke/bin/"
  check="$PWD/scripts/check-bundle.mjs"
  cd "$scratch/smoke"
  pin=$(openssl rand -base64 32 | bin/truman sign)
  TRUMAN_RELEASE_PUBLIC_KEY="$pin" node "$check"
)

session=$(openssl rand -hex 32)
TRUMAN_TOKEN="$session" target/debug/truman-host dist &
services+=("$!")
LOCAL_SESSION="$session" target/debug/truman-playground &
services+=("$!")
for url in http://127.0.0.1:8788/health http://127.0.0.1:8790/settings; do
  deadline=$((SECONDS + 120))
  until curl -fs --max-time 5 "$url" >/dev/null; do
    for pid in "${services[@]}"; do
      kill -0 "$pid" || { echo "Playground process $pid exited during startup" >&2; exit 1; }
    done
    (( SECONDS < deadline )) || { echo "Timed out waiting for $url" >&2; exit 1; }
    sleep 1
  done
done
node --test web/playground.test.mjs
SUITE
