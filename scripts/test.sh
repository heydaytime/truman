#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
scripts/test-package.sh
./truman build
node --test eval/placement/placement.test.mjs
export WRANGLER_SEND_METRICS=false
cargo build --locked -p truman-box -p truman-host
npm test --prefix boxes
node --test crates/box/tests/interop.mjs
cargo test --locked --manifest-path demos/vector/Cargo.toml
npm test --prefix web
