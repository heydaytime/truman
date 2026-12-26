# Embedding Truman in a mobile app

`TaskClient` holds a task, a credential and placement configuration for each approved remote, a connection pool, and local timing history. Keep one client per task and customer session. The device runs trusted Rust code linked into the app. It never downloads executable code or takes jobs from other customers.

The [UniFFI adapter](src/lib.rs) exposes typed calls for invoice de-duplication and route optimization plus a JSON interface for both. Build the mobile libraries and deploy the [same task catalog](../README.md) together. An installed app requests an exact task digest from a server. Keep that digest available for the lifetime of the corresponding app version.

For a coordinated release, build one verified `dist/` bundle and append `--prebuilt` to each platform build command below. This embeds the same task identifiers on both platforms without recompiling Wasm. Use native sources from that release.

## Swift

On Apple silicon with Xcode and the Rust targets `aarch64-apple-ios`, `aarch64-apple-ios-sim` and `wasm32-unknown-unknown`, `./mobile/build.sh apple` builds the release XCFramework and runs the Swift tests on macOS. Add the local Swift package at `mobile/apple` and link its `Truman` product. Included slices support ARM64 iOS 15+, iOS Simulator and macOS 13+.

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

`./mobile/build.sh android` targets Android API 24+ on arm64-v8a and x86_64. The build uses JDK 21, Gradle 9.4.1, Android SDK 36, NDK 28.2.13676358 and Rust targets `aarch64-linux-android`, `x86_64-linux-android` and `wasm32-unknown-unknown`. Set `ANDROID_HOME` to the SDK root. `ANDROID_NDK_HOME` and `GRADLE` override the NDK path and Gradle executable.

The build runs the Kotlin binding tests on the JVM. An app importing `mobile/android/build/outputs/aar/truman-release.aar` as a local file also needs `implementation("net.java.dev.jna:jna:5.19.1@aar")`. Declare the Android `INTERNET` permission in the app when enabling remote calls.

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

## Routing and history

All SDK methods are synchronous. Run computation on a background thread. The default config `{}` is local only. To register endpoints, pass the [native client configuration](../README.md) as a JSON string to the constructor. Obtain a short-lived grant for each remote from the signed-in application's backend using the [customer gateway](../crates/gateway/README.md). Recreate the client when credentials or policy change. Never embed a server secret, issue a grant locally, or let an agent supply endpoint configuration.

Use `placement` to request `auto`, `preferDevice`, `device` or an exact remote name. The app policy constrains every call. `runJson` accepts a JSON string matching the task input and returns a JSON string containing `decision` and `value`. Typed calls and JSON calls dispatch through the same policy and planner. For the itinerary task both compute the work estimate from the point count using `(n-1)² × 2^(n-1)`. The accepted range is 2 through 16 points. Invoice estimates use encoded input length.

`decide(bytes, placement, workUnits)` previews a choice without sending input. Supply the same work estimate for an itinerary preview. `diagnostics()` returns a bounded JSON timing history. Use `resetHistory()` to clear observations, or `{"adaptive":{"enabled":false}}` to disable learning. Scope each client to one session so observations cannot cross users.

### Registering another app-owned function

Build the task with the root CLI, add its crate as a path dependency in `mobile/Cargo.toml`, and include its name in the build-time checks in `mobile/build.rs`. In `mobile/src/lib.rs` add a `TrumanTask` variant and bind that task's manifest and native `execute` function in the constructor. Add the typed input conversion and output serialization to `run_json`. The typed Swift and Kotlin convenience methods are optional. Build both platforms to regenerate all bindings and test the resulting API. Generated files stay out of Git.

## Device tests

After building a platform, `./mobile/test-device.sh apple <simulator-udid>` runs XCTest on that booted simulator. The test target exercises automatic and pinned remote calls against an ephemeral, authenticated Wasmtime host on loopback. `./mobile/test-device.sh android <emulator-serial>` runs the Android instrumentation suite on that booted emulator, including the same local tests that run on the JVM. The Android test APK stays offline.

### Evaluation on Mac Studio

All five macOS and JVM host tests per binding passed. The iPhone 18 Pro simulator on iOS 27.2 passed six XCTest cases. A 3-point route ran locally, a 16-point route went to the real Wasmtime process and both forced invoice destinations returned identical results. This test set an explicit device cost per work unit to exercise placement. Android 17 on an ARM emulator passed six instrumented tests, including task validation, adaptive history reset and a denied remote override. Both SDKs were built with release Rust libraries and exercised from debug test targets.

Each entry below is the median in milliseconds for 11 sequential calls after one warm-up. The tests include the binding, routing, execution and result checks. Typed objects and JSON strings were prepared before timing. JSON results were checked for the expected total without decoding all duplicate records in the calling language.

| Workload | iOS simulator | Android emulator |
| --- | ---: | ---: |
| 2,000 invoices, typed | 2.85 | 650.72 |
| 2,000 invoices, pre-encoded JSON | 2.78 | 30.66 |
| 16-point route, native | 5.07 | 6.24 |
| 16-point route, Wasmtime on loopback | 14.46 | Unmeasured |

Treat these as functional smoke measurements. The host was under severe and changing load while both targets ran. An earlier Android build measured 24.72 ms for typed invoices and 3.19 ms for the native route. The later Android test job took 143 seconds versus 21 seconds previously. Bulk Kotlin record conversion merits profiling on a real phone with stable load. The JSON comparison applies to already serialized data, and it does not include the cost of producing that data.

The iOS test process reported about 195 MiB peak resident size. The Android test process reported 30 to 31 MiB proportional set size after the final batches. These metrics cover entire test processes, use different accounting, and cannot isolate SDK memory use. No physical phones, battery energy or thermal behavior were measured.
