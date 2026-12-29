#!/usr/bin/env bash
# Run project test targets on a specific booted simulator or emulator.
set -euo pipefail
cd "$(dirname "$0")"
if [[ $# != 2 || ( $1 != apple && $1 != android ) || -z $2 ]]; then
    echo "usage: mobile/test-device.sh apple|android <device-id>" >&2
    exit 2
fi
source ./platform.sh
case "$1" in
    apple)
        cargo build --manifest-path ../Cargo.toml --locked --release -p truman-host
        session=$(openssl rand -hex 32)
        log=$(mktemp "$PWD/target/loopback.XXXXXX")
        TRUMAN_TOKEN="$session" ../target/release/truman-host ../dist 127.0.0.1:0 2>"$log" &
        host=$!
        trap 'kill "$host" 2>/dev/null || true; rm -f "$log"' EXIT
        for attempt in {1..100}; do
            if ! kill -0 "$host"; then cat "$log" >&2; exit 1; fi
            if grep -q 'Truman listening' "$log"; then break; fi
            sleep 0.1
        done
        export TEST_RUNNER_TRUMAN_TEST_SESSION="$session"
        TEST_RUNNER_TRUMAN_TEST_ORIGIN=$(awk '/Truman listening/{print $4}' "$log")
        export TEST_RUNNER_TRUMAN_TEST_ORIGIN
        [[ $TEST_RUNNER_TRUMAN_TEST_ORIGIN =~ ^http://127\.0\.0\.1:[0-9]+$ ]] || { cat "$log" >&2; exit 1; }
        curl -q --noproxy '*' -fsS "$TEST_RUNNER_TRUMAN_TEST_ORIGIN/health" >/dev/null
        cd apple
        xcodebuild test -scheme Truman -destination "platform=iOS Simulator,id=$2" \
            -derivedDataPath "$PWD/../target/simulator" -parallel-testing-enabled NO \
            SWIFT_ACTIVE_COMPILATION_CONDITIONS=TRUMAN_LOOPBACK_TEST
        ;;
    android)
        ANDROID_SERIAL="$2" run_gradle --offline connectedDebugAndroidTest
        grep 'medianMs=' android/build/outputs/androidTest-results/connected/debug/*/logcat-dev.truman.sdk.TrumanBatchTest-batches.txt
        ;;
esac
