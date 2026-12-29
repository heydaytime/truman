#!/usr/bin/env bash
# Package a signed catalog and host-platform services without keys or runtime state.
set -euo pipefail
cd "$(dirname "$0")/.."
platform=$(uname -s)
case "$platform" in
    Linux) rm -rf target/portable ;;
    Darwin) scripts/handoff.py verify bundle ;;
    *) echo "Unsupported bundle platform: $platform" >&2; exit 1 ;;
esac
: "${TRUMAN_RELEASE_PUBLIC_KEY:?pin the release verification key}"
./truman verify --signed
cargo build --locked --release -p truman-host -p truman-gateway -p truman-cli -p truman-box
triple=$(rustc -vV | awk '/^host:/ {print $2}')
tmp=$(mktemp -d "$PWD/target/release-package.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
dir="$tmp/truman-$triple"
mkdir -p "$dir/bin"
cp -RP dist "$dir/dist"
cp target/release/{truman,truman-gateway,truman-host,truman-box} "$dir/bin/"
cp boxes/vendor/quickjs/LICENSE "$dir/LICENSE-quickjs"
cp LICENSE "$dir/"

portable="$PWD/target/portable"
if [[ $platform == Linux ]]; then
    portable="$tmp/portable"
    mkdir "$portable" "$tmp/web"
    npm run build --prefix boxes
    cp LICENSE web/{README.md,package.json,index.mjs,index.d.mts,abi.mjs,worker.mjs} "$tmp/web/"
    (cd "$tmp/web" && npm pack --ignore-scripts --pack-destination "$portable" --silent)
    (cd boxes && npm pack --ignore-scripts --pack-destination "$portable" --silent)
    scripts/check-sdk.sh "$tmp/consumer" "$portable" "$dir/bin/truman-box"
fi
cp "$portable"/truman-{web,box}-*.tgz "$dir/"
"$dir/bin/truman" verify --signed "$dir/dist"
(cd "$dir" && find bin dist -type f -print | LC_ALL=C sort | while read -r file; do shasum -a 256 "$file"; done >SHA256SUMS && shasum -a 256 *.tgz LICENSE* >>SHA256SUMS)
COPYFILE_DISABLE=1 tar -czf "$tmp/truman-$triple.tar.gz" -C "$tmp" "truman-$triple"
mv "$tmp/truman-$triple.tar.gz" target/
if [[ $platform == Linux ]]; then
    mv "$portable" target/portable
    scripts/handoff.py record bundle
fi
echo "target/truman-$triple.tar.gz"
