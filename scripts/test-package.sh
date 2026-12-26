#!/usr/bin/env bash
# Test a consumer task in an isolated workspace without changing the checkout's catalog.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"
cargo build --locked -p truman-host -p truman-cli
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/target}"
sandbox=$(mktemp -d "$PWD/target/truman-package.XXXXXX")
trap 'rm -rf "$sandbox"' EXIT
mkdir -p "$sandbox/crates"
cp -R crates/guest crates/router "$sandbox/crates"
cp rust-toolchain.toml Cargo.lock "$sandbox"
sed 's/,"examples\/\*"//; s/, "examples\/\*"//' Cargo.toml >"$sandbox/Cargo.toml"
cd "$sandbox"
cli="$CARGO_TARGET_DIR/debug/truman"
host="$CARGO_TARGET_DIR/debug/truman-host"
"$cli" new addition
"$cli" build addition
"$cli" verify
test "$("$host" dist --run addition <tasks/addition/sample.json)" = '{"ok":6}'
if "$cli" new addition >duplicate.log 2>&1; then exit 1; fi
if "$cli" build ../bad >invalid.log 2>&1; then exit 1; fi
"$cli" verify
printf 'corrupt' >>dist/addition/addition.wasm
if "$cli" verify >bad.log 2>&1; then exit 1; fi
grep -q 'mismatch' bad.log
if "$host" dist --run addition <tasks/addition/sample.json >bad.log 2>&1; then exit 1; fi
grep -q 'digest mismatch' bad.log
echo "Scaffold, build, verify, execute and artifact rejection passed"
