#!/usr/bin/env bash
# Consume a verified catalog on both hosts. Only Linux generates bindings.
set -euo pipefail
cd "$(dirname "$0")"
if [[ $# != 2 || ${2:-} != --prebuilt ]]; then
    echo "usage: mobile/build.sh swift|prepare|android|apple --prebuilt" >&2
    exit 2
fi
source ./platform.sh
export CARGO_TARGET_DIR="$PWD/target"
cargo build --locked --release --lib

if [[ $1 == apple ]]; then
    cargo build --locked --release --lib --target aarch64-apple-ios --target aarch64-apple-ios-sim
    mkdir -p apple/Sources/Truman target/headers
    cp target/swift/Truman.swift apple/Sources/Truman/
    cp target/swift/TrumanFFI.h target/headers/
    cp target/swift/TrumanFFI.modulemap target/headers/module.modulemap
    rm -rf apple/TrumanFFI.xcframework
    xcodebuild -create-xcframework \
        -library target/release/libtruman_mobile.a -headers target/headers \
        -library target/aarch64-apple-ios/release/libtruman_mobile.a -headers target/headers \
        -library target/aarch64-apple-ios-sim/release/libtruman_mobile.a -headers target/headers \
        -output apple/TrumanFFI.xcframework
    exec swift test --package-path apple
fi

cargo build --locked --features bindgen --bin bindgen
generate() {
    target/debug/bindgen generate --config uniffi.toml --no-format \
        --language "$1" --out-dir "$2" target/release/libtruman_mobile.so
}
if [[ $1 == swift ]]; then
    rm -rf target/swift
    generate swift target/swift
    ../scripts/handoff.py record mobile
    exit 0
fi

generate kotlin android/src/main/kotlin
bin="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin"
for arch in aarch64 x86_64; do
    abi=$arch
    if [[ $arch == aarch64 ]]; then abi=arm64-v8a; fi
    triple="$arch-linux-android"
    linker="$bin/${triple}24-clang"
    key=$(echo "$triple" | tr '[:lower:]-' '[:upper:]_')
    env "CARGO_TARGET_${key}_LINKER=$linker" "CC_${triple//-/_}=$linker" \
        "AR_${triple//-/_}=$bin/llvm-ar" cargo build --release --locked --lib --target "$triple"
    output="android/src/main/jniLibs/$abi"
    mkdir -p "$output"
    cp "target/$triple/release/libtruman_mobile.so" "$output/"
done
if [[ $1 == prepare ]]; then
    run_gradle assembleRelease prepareOfflineTests
else
    run_gradle --offline assembleRelease testDebugUnitTest
fi
