# Embedding the invoice task

This example builds typed Swift and Kotlin bindings from [one Rust adapter](src/lib.rs) via UniFFI. It links the trusted invoice function and the Rust router into the app. The device does not fetch code or serve other users. The generated package contains the matching Wasm digest so the remote must serve that exact build. Rebuild mobile artifacts and redeploy the remote together when changing the task.

The build scripts run the shared invoice build and the host-side binding tests. Generated Swift, Kotlin, native libraries and archives stay out of Git.

## Swift

On Apple silicon with Xcode and Rust targets `aarch64-apple-ios`, `aarch64-apple-ios-sim` and `wasm32-unknown-unknown`, `./mobile/build.sh apple` produces a local Swift package at `mobile/apple`. Its XCFramework includes ARM64 iOS, iOS Simulator and macOS. Add the package's `Truman` product to an app target.

```swift
import Truman

let report = try await Task.detached {
    try findDuplicates(invoices: [
        Invoice(id: "a", vendor: "Acme", number: "42", cents: 100),
        Invoice(id: "b", vendor: "acme", number: "42", cents: 100),
    ], placement: "device")
}.value

print(report.decision.target, report.value.totalDuplicateCents)
```

## Kotlin

`./mobile/build.sh android` targets Android API 24+ on arm64-v8a and x86_64. The build uses JDK 21, Gradle 9.4.1, Android SDK 36 and NDK 28.2.13676358. Set `ANDROID_HOME` to the SDK root. `ANDROID_NDK_HOME` and `GRADLE` override the NDK path and Gradle executable. Rust targets are `aarch64-linux-android`, `x86_64-linux-android` and `wasm32-unknown-unknown`.

An app using the built `mobile/android/build/outputs/aar/truman-release.aar` as a local file also needs `implementation("net.java.dev.jna:jna:5.19.1@aar")`. Declare the Android `INTERNET` permission in the app only if enabling remote execution.

```kotlin
import dev.truman.sdk.Invoice
import dev.truman.sdk.findDuplicates

// Run on a background thread.
val report = findDuplicates(listOf(
    Invoice("a", "Acme", "42", 100uL),
    Invoice("b", "acme", "42", 100uL),
), placement = "device")
println(report.decision.target)
println(report.value.totalDuplicateCents)
```

## Routing

Both entry points are synchronous and default to `config = "{}"`, `placement = "auto"`. With no remotes, the call stays on the device. Pass the [Rust client configuration](../README.md) as a JSON string in `config` to register authorized destinations. The caller can request `"auto"`, `"preferDevice"`, `"device"` or a named destination, subject to the app's policy. Keep policy and endpoint configuration under app control, separate from agent input.

The demo servers use a shared bearer credential for testing. For a shipped app, put them behind a service that authorizes the signed-in user, accepts a short-lived session token and supplies the upstream credential privately. Never embed a server credential in an app.
