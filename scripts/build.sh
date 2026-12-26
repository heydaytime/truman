#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"
name=${1:-invoices}
[[ "$name" =~ ^[a-z][a-z0-9_]*$ && "$name" != "router" ]] || { echo "Expected a Rust task crate name" >&2; exit 1; }
export CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS="--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=$PWD=/src -C link-arg=--max-memory=33554432"
cargo build --locked --target wasm32-unknown-unknown --profile wasm -p "$name" -p truman-router
out="${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/wasm"
mkdir -p dist
cp "$out/$name.wasm" "dist/$name.wasm"
cp "$out/$name.wasm" dist/task.wasm
cp "$out/truman_router.wasm" dist/router.wasm
digest() { shasum -a 256 "$1" | cut -d' ' -f1; }
printf '{"name":"%s","digest":"%s","routerDigest":"%s"}\n' "$name" "$(digest "dist/$name.wasm")" "$(digest dist/router.wasm)" > dist/manifest.json
cat dist/manifest.json
