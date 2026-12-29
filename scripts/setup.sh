#!/usr/bin/env bash
# Dependency downloads finish before any offline verification.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/linux-env.sh
case ${1:-} in
android)
    export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
    export PATH="$HOME/.local/bin:$PATH"
    "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --sdk_root="$ANDROID_HOME" \
        'platforms;android-36' 'ndk;28.2.13676358' 'build-tools;36.0.0' 'platform-tools'
    tools="$HOME/.local/share/truman"
    if [[ ! -x "$tools/gradle-9.4.1/bin/gradle" ]]; then
        mkdir -p "$tools"
        tmp=$(mktemp -d "$tools/download.XXXXXX")
        trap 'rm -rf "$tmp"' EXIT
        curl -fsSL https://services.gradle.org/distributions/gradle-9.4.1-bin.zip -o "$tmp/gradle.zip"
        echo "2ab2958f2a1e51120c326cad6f385153bb11ee93b3c216c5fccebfdfbb7ec6cb  $tmp/gradle.zip" | sha256sum -c -
        unzip -q "$tmp/gradle.zip" -d "$tmp"
        mv "$tmp/gradle-9.4.1" "$tools/"
    fi
    source scripts/android-env.sh
    rustup target add aarch64-linux-android x86_64-linux-android
    exit ;;
"") ;;
*) echo "usage: scripts/setup.sh [android]" >&2; exit 2 ;;
esac
rustup target add wasm32-unknown-unknown
rustup component add clippy rustfmt
for manifest in Cargo.toml {mobile,demos/vector,boxes/vendor/quickjs/meter}/Cargo.toml; do
    cargo fetch --locked --manifest-path "$manifest"
done
npm ci --prefix web --no-audit --no-fund
npm ci --ignore-scripts --prefix boxes --no-audit --no-fund
web/node_modules/.bin/playwright install --only-shell chromium
