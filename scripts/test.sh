#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
scripts/test-package.sh
./truman build
export WRANGLER_SEND_METRICS=false
cargo build --locked -p truman-box -p truman-host
npm test --prefix boxes
if [[ -n "${TRUMAN_TEST_PYTHON:-}" ]]; then
  "$TRUMAN_TEST_PYTHON" -m unittest discover -s learning -t .
else
  python3 -m unittest learning.test_traces learning.test_audit learning.test_evidence
fi
"${TRUMAN_TEST_PYTHON:-python3}" -m learning.study --check
node --test crates/box/tests/interop.mjs
cargo test --locked --manifest-path demos/vector/Cargo.toml
npm test --prefix web
