# Embedding Truman in a mobile app

`TaskClient` holds a task, a credential and placement configuration for each approved remote, a connection pool, and local timing history. Keep one client per task and customer session. The device runs trusted Rust code linked into the app. It never downloads executable code or takes jobs from other customers.

The [UniFFI adapter](src/lib.rs) exposes typed calls for invoice de-duplication, route optimization and local agent log analysis. All three tasks also have a JSON interface. Build the mobile libraries and deploy the [same task catalog](../README.md) together. An installed app requests an exact task digest from a server. Keep that digest available for the lifetime of the corresponding app version.

Start from one Linux `dist/` catalog with invoices, itinerary and triage. On Linux, `./truman test` creates a development catalog and runs the mobile Rust tests. For a release, follow the [signing procedure](../deploy/README.md#release-gate) before generating bindings. Every mobile build requires `--prebuilt` and verifies the catalog. No mobile command rebuilds Wasm. Run the commands below from the repository root.

## Swift

1. On Linux, run `./mobile/build.sh swift --prebuilt`. UniFFI reads the Linux host library and writes `Truman.swift`, `TrumanFFI.h` and `TrumanFFI.modulemap` to `mobile/target/swift/`.
2. Run `scripts/handoff.py export mobile` on Linux. Transfer the archive to the Mac and obtain its SHA-256 digest through a trusted channel. From a Mac checkout at the same Git commit, run `scripts/handoff.py import mobile FILE SHA256` to import the catalog and generated files.
3. On Apple silicon with Xcode and the Rust targets `aarch64-apple-ios` and `aarch64-apple-ios-sim`, run `./mobile/build.sh apple --prebuilt`. It verifies the commit, catalog and imported bindings, compiles the native libraries, builds the release XCFramework and runs the macOS Swift tests.

Add the local Swift package at `mobile/apple` and link its `Truman` product. Included slices support ARM64 iOS 15+, iOS Simulator and macOS 13+.

```swift
import Truman

let invoices = try TaskClient(task: .invoices)
let result = try await Task.detached {
    try invoices.findDuplicates(invoices: [
        Invoice(id: "a", vendor: "Acme", number: "42", cents: 100),
        Invoice(id: "b", vendor: "acme", number: "42", cents: 100),
    ], placement: "device")
}.value
print(result.decision.target, result.value.totalDuplicateCents)
```

## Kotlin

Use Linux x86_64 with JDK 21 and the Android command-line tools. `ANDROID_HOME` defaults to `~/Android/Sdk`. Run `scripts/setup.sh android` to provision Gradle 9.4.1, Android SDK 36, NDK 28.2.13676358 and Rust targets `aarch64-linux-android` and `x86_64-linux-android`. Both Android entry points use [the shared environment](../scripts/android-env.sh) to select the cached Gradle executable and SDK.

Run `./mobile/build.sh prepare --prebuilt` with dependency downloads available to assemble the library and cache the JVM and emulator test inputs. This step runs no tests. Repeat it when dependencies change or the cache is cleared. Then `./mobile/build.sh android --prebuilt` generates the Kotlin bindings, builds the Android API 24+ library for arm64-v8a and x86_64 and runs the JVM tests with Cargo and Gradle offline.

An app importing `mobile/android/build/outputs/aar/truman-release.aar` as a local file also needs `implementation("net.java.dev.jna:jna:5.19.1@aar")`. Declare the Android `INTERNET` permission in the app when enabling remote calls.

```kotlin
import dev.truman.sdk.*

val routes = TaskClient(TrumanTask.ITINERARY)
try {
    // Run on a background thread. A long-lived client can serve many calls.
    val report = routes.shortestRoute(listOf(Point(0, 0), Point(3, 4)))
    println(report.value.distance)
} finally {
    routes.close()
}
```

## Analyze agent logs locally

A triage client operates entirely on the device. It discards configured remote endpoints, honors any restriction on device execution and rejects a remote pin. No network access or user grant is required. The same restriction applies to `runJson` calls for individual `scan` and `windows` stages.

Pass a UTF-8 JSONL string to `analyzeJsonl` on a background thread. The input limit is 32 MiB and 100,000 events. Each line must contain one JSON object with a recognized `status`. The optional `usage` object contains token counts. LF, CRLF and a final newline are supported. Empty lines and malformed records fail without echoing the input.

```swift
let logs = try TaskClient(task: .triage)
let summary = try logs.analyzeJsonl(jsonl: #"{"status":"completed","usage":{"total_tokens":12}}"#)
```

```kotlin
val summary = TaskClient(TrumanTask.TRIAGE).use { logs ->
    logs.analyzeJsonl("""{"status":"completed","usage":{"total_tokens":12}}""")
}
```

The scanner processes blocks of 100 runs and feeds only `[runs, failures]` pairs to the shift detector. The returned JSON string contains the complete list of windows, aggregate counts and a possible failure-rate increase. A detected shift includes the split position and the counts on each side. No prompts, event text or individual records are included.

```json
{
  "windows": [[1, 0]],
  "totals": {"runs": 1, "failures": 0, "tokens": 12, "failedTokens": 0},
  "shift": null
}
```

## Routing and history

All SDK methods are synchronous. Run computation on a background thread. The default config `{}` is local only. To register endpoints, pass the [native client configuration](../README.md) as a JSON string to the constructor. Obtain a short-lived grant for each remote from the signed-in application's backend using the [customer gateway](../crates/gateway/README.md). Recreate the client when credentials or policy change. Never embed a server secret, issue a grant locally, or let an agent supply endpoint configuration.

Use `placement` to request `auto`, `preferDevice`, `device` or an exact remote name. The app policy constrains every call. `runJson` accepts a JSON string matching the task input and returns a JSON string containing `decision` and `value`. Invoice and itinerary calls use the shared planner. Triage always requires local execution and records no timing history. For the itinerary task both compute the work estimate from the point count using `(n-1)² × 2^(n-1)`. The accepted range is 2 through 16 points. Invoice estimates use encoded input length.

`decide(bytes, placement, workUnits)` previews a choice without sending input. Supply the same work estimate for an itinerary preview. `diagnostics()` returns a bounded JSON timing history. Use `resetHistory()` to clear observations, or `{"adaptive":{"enabled":false}}` to disable learning. Scope each client to one session so observations cannot cross users.

### Registering another app-owned function

Build the task with the root CLI, add its crate as a path dependency in `mobile/Cargo.toml`, and include its name in the build-time checks in `mobile/build.rs`. In `mobile/src/lib.rs` add a `TrumanTask` variant and bind that task's manifest and native `execute` function in the constructor. Add the typed input conversion and output serialization to `run_json`. The typed Swift and Kotlin convenience methods are optional. Build both platforms to regenerate all bindings and test the resulting API. Generated files stay out of Git.

## Device tests

After building the corresponding platform, run the suite on a booted device.

- On the Mac, `./mobile/test-device.sh apple <simulator-udid>` rechecks the mobile handoff before running XCTest. The tests exercise automatic and pinned remote calls against an ephemeral, authenticated Wasmtime host on loopback.
- On Linux, `./mobile/test-device.sh android <emulator-serial>` runs the Android instrumentation suite with Gradle offline, including the same local tests that run on the JVM. The test APK stays offline.

### Evaluation on macOS

Seven macOS Swift tests, seven JVM Kotlin tests and three mobile Rust integration tests passed. The iPhone 18 Pro simulator on iOS 27.2 passed eight XCTest cases, including the agent log tests. A 3-point route ran locally, a 16-point route went to the real Wasmtime process and both forced invoice destinations returned identical results. This test set an explicit device cost per work unit to exercise placement. An Android 17 ARM foldable emulator passed eight instrumented tests, including agent logs, task validation, adaptive history reset and a denied remote override. Both SDKs were built with release Rust libraries and exercised from debug test targets.

The timing table preserves the earlier six-case runs on each platform for comparison. Each entry below is the median in milliseconds for 11 sequential calls after one warm-up. The tests include the binding, routing, execution and result checks. Typed objects and JSON strings were prepared before timing. JSON results were checked for the expected total without decoding all duplicate records in the calling language.

| Workload | iOS simulator | Android emulator |
| --- | ---: | ---: |
| 2,000 invoices, typed | 2.85 | 650.72 |
| 2,000 invoices, pre-encoded JSON | 2.78 | 30.66 |
| 16-point route, native | 5.07 | 6.24 |
| 16-point route, Wasmtime on loopback | 14.46 | Unmeasured |

Treat these as functional smoke measurements. The host was under severe and changing load while both targets ran. An earlier Android build measured 24.72 ms for typed invoices and 3.19 ms for the native route. The later Android test job took 143 seconds versus 21 seconds previously. Bulk Kotlin record conversion merits profiling on a real phone with stable load. The JSON comparison applies to already serialized data, and it does not include the cost of producing that data.

The iOS test process reported about 195 MiB peak resident size. The Android test process reported 30 to 31 MiB proportional set size after the final batches. These metrics cover entire test processes, use different accounting, and cannot isolate SDK memory use. No physical phones, battery energy or thermal behavior were measured.

In the eight-case rerun the iOS simulator took 2.07 ms for typed invoices, 1.20 ms for JSON and 1.60 ms for the local route. Android on the foldable emulator took 31.51 ms, 2.22 ms and 1.83 ms respectively. Load and emulator configuration changed, so these differences cannot be attributed to code improvements.
