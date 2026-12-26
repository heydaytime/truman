#!/usr/bin/env bash
# Package a signed catalog and host-platform services without keys or runtime state.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${TRUMAN_RELEASE_PUBLIC_KEY:?pin the release verification key}"
./truman verify --signed
cargo build --locked --release -p truman-host -p truman-gateway -p truman-cli
triple=$(rustc -vV | awk '/^host:/ {print $2}')
tmp=$(mktemp -d "$PWD/target/release-package.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
dir="$tmp/truman-$triple"
mkdir -p "$dir/bin" "$tmp/web"
cp -RP dist "$dir/dist"
cp target/release/{truman,truman-gateway,truman-host} "$dir/bin/"
cp LICENSE "$dir/"
cp LICENSE web/{README.md,package.json,index.mjs,index.d.mts,abi.mjs,worker.mjs} "$tmp/web/"
(cd "$tmp/web" && npm pack --ignore-scripts --pack-destination "$dir" --silent)
# Install and exercise the actual archive as a fresh downstream project.
(cd "$tmp" && npm install --ignore-scripts --offline --no-audit --no-fund --no-package-lock "$dir"/*.tgz &&
  node --input-type=module -e 'import { createTruman, TrumanBusyError } from "@truman/web";
    if (typeof createTruman !== "function" || new TrumanBusyError().name !== "TrumanBusyError") process.exit(1)')
"$dir/bin/truman" verify --signed "$dir/dist"
(cd "$dir" && find bin dist -type f -print | LC_ALL=C sort | while read -r file; do shasum -a 256 "$file"; done >SHA256SUMS && shasum -a 256 *.tgz LICENSE >>SHA256SUMS)
COPYFILE_DISABLE=1 tar -czf "$tmp/truman-$triple.tar.gz" -C "$tmp" "truman-$triple"
mv "$tmp/truman-$triple.tar.gz" target/
echo "target/truman-$triple.tar.gz"
