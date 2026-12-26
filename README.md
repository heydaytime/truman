# Truman

Truman lets an app run a customer's own computation on their device, a self-hosted server or Cloudflare. The app chooses the destinations it trusts. A local Rust router picks one for each call. Devices never register as workers or take jobs from other customers.

This is a testing release. It ships one complete integration, finding duplicate invoices. The same Rust task runs natively through Swift, Kotlin and Rust, and as WebAssembly in a browser, a Wasmtime server and a Cloudflare Worker.

## Try the playground

With rustup, the pinned Rust toolchain, the `wasm32-unknown-unknown` target, Bash, OpenSSL, curl and shasum available, `./scripts/demo.sh` builds the task and starts the [local playground](http://127.0.0.1:8790) and a Wasmtime server on loopback port 8788. The first release build compiles Wasmtime. The app generates synthetic data, exposes no file picker, and keeps history in the tab. Both processes stop with the launcher.

The browser and local server work without a cloud account. Set `TRUMAN_CLOUD_URL` to the deployed Worker's HTTPS origin and supply its server credential as `TRUMAN_TOKEN` to enable Cloudflare in the demo. The app gateway adds the credential on the server. The browser gets a temporary token for the loopback Wasmtime process. The playground assumes a trusted, single-user development machine. Keep it on loopback.

- Try 2,000 invoices on **Standard** and **Slower device** with automatic placement. These settings change estimates only. Actual elapsed time is measured independently.
- Pin Cloudflare or the local server to send the synthetic input there. Compare the result and transmitted bytes with **This browser**.
- Enable **Keep data in this browser** and pin a remote. The call fails before transmission.

## Embed a task

A task is a Rust function from one serializable input to one serializable output. Start from [the invoice crate](examples/invoices/src/lib.rs). Use a workspace crate with `cdylib` and `rlib` outputs and a dependency on [truman-guest](crates/guest). Export one function per crate.

```rust
pub fn sum(values: Vec<u32>) -> Result<u64, String> {
    Ok(values.into_iter().map(u64::from).sum())
}

truman_guest::export!(sum);
```

`./scripts/build.sh invoices` compiles the task and router, caps Wasm linear memory at 32 MiB and writes the named task, a deployment copy called `task.wasm`, `router.wasm` and `manifest.json` into `dist/`. Pass another workspace package name for a different task. Use a lower-case Rust identifier. The manifest pins both module digests. Distribute the same build together and bind the native implementation from the same source revision.

| App | Integration |
| --- | --- |
| Browser | [Browser SDK and example](web/README.md) with a Web Worker and TypeScript declarations |
| iOS, macOS, Android | [Swift and Kotlin bindings](mobile/README.md) built with UniFFI from a task-specific Rust adapter |
| Native Rust | [Blocking Rust client](crates/truman/src/lib.rs) with typed Serde input and output |

```rust
let manifest = std::fs::read_to_string("dist/manifest.json")?;
let client = truman::Client::new(&manifest, truman::Config::default(), invoices::execute)?;
let run: truman::Run<invoices::Report> = client.run(&batch, "auto")?;
println!("{} found {} duplicates", run.decision.target, run.value.duplicates.len());
```

A default client is local only. Bind a separate policy to each task. In an agent application, expose approved functions and typed arguments to the model. Keep configuration, credentials, routing permissions and result disclosure under app control. A local task result can still contain private data.

## Placement contract

The [router](crates/router/src/lib.rs) runs entirely inside the caller. Both native and browser clients use this Rust implementation. Its inputs are the serialized byte count, the current profiles, the app policy and the requested placement.

```json
{
  "policy": {
    "allowed": ["device", "home", "cloudflare"],
    "maxRemoteBytes": 262144,
    "localBudgetMs": 25
  },
  "device": { "msPerKiB": 0.4 },
  "remotes": [{
    "name": "home",
    "url": "https://compute.example.com",
    "token": "<short-lived application token>",
    "available": true,
    "baseMs": 5,
    "msPerKiB": 0.02,
    "uploadMbps": 100
  }]
}
```

This is the native client configuration shape. The browser takes a token callback. Only registered endpoints can execute. Excluding a name from `allowed` prevents its use. An empty list denies all. Omit the list to allow every registered target. Explicitly unavailable destinations and remotes over the upload limit are excluded first.

| Requested placement | Decision among eligible destinations |
| --- | --- |
| `auto` | Keep work within the local time budget on the device, otherwise minimize estimated duration |
| `preferDevice` | Choose the device whenever eligible, otherwise minimize estimated duration |
| `device` | Require local execution |
| A registered name | Require that exact endpoint |
| Custom logic | Return a placement from a browser callback or compute a placement in the calling app before invoking the SDK |

No eligible target means an error. A pin never overrides policy. A failed request is never retried elsewhere. A successful call returns `value` plus `decision` with the target, reason and estimated milliseconds. Rust clients can call `decide` without performing I/O.

The estimate is `baseMs + msPerKiB × inputKiB + transferMs`. Transfer is zero locally and `8 × inputBytes / (1000 × uploadMbps)` remotely. Base time should include latency, queueing and any expected response overhead. The default local budget is 25 ms. Default profiles favor local execution. Supply measured profiles for your task and device class. Availability comes from the app or the browser's online hint. The SDK does not probe servers, learn timings, measure battery or discover nearby devices.

## Run an endpoint

The [Wasmtime host](crates/host) loads one operator-supplied Wasm file at startup. `cargo run --release -p truman-host -- dist/invoices.wasm` binds to 127.0.0.1:8788 by default and requires `TRUMAN_TOKEN`. A second argument sets the listen address. It rejects host imports, reuses compiled code and creates fresh memory per call. It limits each invocation to 32 MiB of Wasm memory and 500 million fuel units, with at most eight concurrent calls per process.

The [Worker adapter](cloudflare/index.mjs) bundles the same task at deployment. With the project-local Wrangler installed, Cloudflare credentials configured and the server token injected, `./scripts/deploy.sh` builds the invoice task, deploys the Worker named in [its config](cloudflare/wrangler.jsonc) and sets the token. A new task needs its own deployment name or it will replace the current endpoint.

Both implement the same protocol.

- `GET /health` returns the SHA-256 digest of the deployed task.
- `POST /v1/run/<digest>` accepts a bearer-authenticated JSON body. Each direction is limited to 1 MiB. The response is `{"ok": value}` or `{"error": message}`. Non-200 statuses are transport failures.
- Callers send input only. Neither endpoint accepts a module, script, filesystem path or another destination from the request.

Use HTTPS beyond loopback. The self-hosted service needs TLS termination. For customer deployment, put a gateway in front of either service to authenticate users, authorize each task and enforce quotas. Never put the shared server token in a shipped client. Digests prevent accidental version mismatch and do not authenticate an untrusted server. Keep previous versions available for installed apps or reject stale calls explicitly.

Native code is trusted app code. The browser and Cloudflare use their own WebAssembly engines, with platform-specific limits. Reserve these paths for reviewed, bounded, side-effect-free tasks. The SDK offers no arbitrary downloaded code, distributed pool, shared filesystem, transparent state migration or background execution.

## Verification

`npm ci --prefix web` installs the development tools. With Playwright Chromium installed or `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` set, `./scripts/test.sh` checks formatting, strict Clippy, workspace tests, Wasm compilation and the browser against local workerd. Mobile builds have separate [binding tests](mobile/README.md).

With the playground running, `node --test web/playground.test.mjs` verifies actual routing, privacy and results. `node web/measure.mjs` checks every duplicate and times eleven warm calls per destination and input size after one warm-up. Both send synthetic data to the real Worker when configured. See [the initial measurements](MEASUREMENTS.md).
