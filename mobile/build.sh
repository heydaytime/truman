#!/usr/bin/env bash
# Build the task SDK and test the generated bindings against the host library.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
case "${1:-}" in
    apple|android) platform=$1 ;;
    *) echo "usage: mobile/build.sh apple|android [--prebuilt]" >&2; exit 2 ;;
esac
if [[ ${2:-} == --prebuilt ]]; then ../truman verify; else ../truman build; fi
export CARGO_TARGET_DIR="$PWD/target"
export MACOSX_DEPLOYMENT_TARGET=13.0 IPHONEOS_DEPLOYMENT_TARGET=15.0
cargo test --locked --tests
cargo build --locked --release --lib
cargo build --locked --features bindgen --bin bindgen
case "$(uname -s)" in
    Darwin) host_lib=target/release/libtruman_mobile.dylib; toolchain=darwin-x86_64 ;;
    Linux) host_lib=target/release/libtruman_mobile.so; toolchain=linux-x86_64 ;;
    *) echo "Build on macOS or Linux" >&2; exit 1 ;;
esac
generate() {
    target/debug/bindgen generate --config uniffi.toml --no-format \
        --language "$1" --out-dir "$2" "$host_lib"
}
if [[ $platform == apple ]]; then
    cargo build --locked --release --lib --target aarch64-apple-ios --target aarch64-apple-ios-sim
    generate swift target/swift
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
    swift test --package-path apple
else
    : "${ANDROID_HOME:?set ANDROID_HOME to the Android SDK}"
    ndk="${ANDROID_NDK_HOME:-$ANDROID_HOME/ndk/28.2.13676358}"
    bin="$ndk/toolchains/llvm/prebuilt/$toolchain/bin"
    generate kotlin android/src/main/kotlin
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
    "${GRADLE:-gradle}" -p android assembleRelease testDebugUnitTest
fi
