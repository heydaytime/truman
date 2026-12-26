# Truman

Truman lets an app run a customer's own computation on their device, a self-hosted server or Cloudflare. The app chooses the destinations it trusts. A local Rust router picks one for each call. Devices never register as workers or take jobs from other customers.

[Try the live agent trace inspector](https://truman-trace.belose-mihir.workers.dev) · [Pilot evidence and demo guide](PILOT.md) · [Deployment and rollback](deploy/README.md)

This pilot release includes [agent trace analysis](examples/triage/src/lib.rs), [invoice matching](examples/invoices/src/lib.rs) and [exact route planning](examples/itinerary/src/lib.rs). An app can use its own Rust functions. The same source runs natively on Apple, Android and Rust clients and as WebAssembly in the browser, on Wasmtime and on Cloudflare. JavaScript connects browser and Worker APIs to Wasm. There is no Node.js service on the execution path.

[Measured results](MEASUREMENTS.md) include direct execution, tuned local worker pools, automatic placement, network calls and the limitations we found.

## Playground

With rustup, the pinned toolchain, the `wasm32-unknown-unknown` target, Bash, OpenSSL and curl, `./truman demo` builds the three tasks and starts the [playground](http://127.0.0.1:8790). It runs an authenticated Wasmtime host on port 8788 and two loopback gateways on 8791 and 8790. The first release build compiles Wasmtime. The launcher owns the demo processes.

The browser and local server work without a cloud account. Setting `TRUMAN_CLOUD_URL` to a deployed Worker origin and supplying its server credential in `TRUMAN_TOKEN` enables Cloudflare. The playground acts as the app backend for one trusted local user. It issues short-lived grants only after a remote has been selected. Use synthetic data and keep this demo on loopback.

- The slower and busy profiles change estimates. Elapsed time measures a real invocation. The worker selector affects concurrent calls, so use the [measurement harness](web/measure.mjs) for bursts.
- Pin a destination to compare results, transmitted input and measured time. Enabling **Keep data in this browser** blocks remote pins before an upload.
- **Save for offline use** caches the app shell and versioned task assets. Reload offline to run either task. Tokens, settings and invocations stay out of the cache. Browser storage can be evicted.

## Build one release

The repository launcher uses Cargo and the checked-in lockfile. These commands build the catalog and exercise the route planner.

```sh
./truman build
./truman verify
./truman run itinerary < examples/itinerary/sample.json
```

`./truman new totals` creates a Rust workspace task in `tasks/totals/` with a sample input. `./truman build invoices itinerary triage totals` packages exactly those tasks, replacing the previous catalog. An unqualified build always selects the three built-in examples. The CLI validates module hashes, a common router build, manifests and the Worker registry before replacing `dist/`.

- `dist/catalog.json` maps task names to SHA-256 digests. `dist/registry.mjs` bundles those tasks into one Worker.
- Each `dist/<name>/` contains `manifest.json`, `router.wasm` and `<name>.wasm`. Serve all three from a trusted origin.
- Distribute a single verified package to every destination. We observed different Wasm digests from independent macOS and Linux builds of the same source. Use `./truman demo --prebuilt`, `./truman deploy --prebuilt` and `./mobile/build.sh apple --prebuilt` or `android --prebuilt` to consume the same bundle. The playground uses invoices and itinerary. The mobile SDK requires all three built-ins.
- The [release verifier](crates/cli/README.md) authenticates the package with a pinned Ed25519 key. Unsigned development builds only detect mismatches. Neither check proves that a linked native function matches a Wasm module. Build native implementations from the same release and keep previous digests reachable while older apps depend on them.

A signed build supports `./truman bundle`, which assembles the platform-specific CLI, Wasmtime host, gateway, signed task catalog and installable browser SDK. The CLI binary in that archive directly supports package verification. The repository launcher orchestrates builds and deployments.

## Embed a task

A task is a Rust function from one serializable input to one serializable output. Start from [the invoice crate](examples/invoices/src/lib.rs). Use a workspace crate with `cdylib` and `rlib` outputs and a dependency on [truman-guest](crates/guest). Export one function per crate.

```rust
pub fn sum(values: Vec<u32>) -> Result<u64, String> {
    Ok(values.into_iter().map(u64::from).sum())
}

truman_guest::export!(sum);
```

| App | Integration |
| --- | --- |
| Browser | [Browser SDK and example](web/README.md) with a Web Worker and TypeScript declarations |
| iOS, macOS, Android | [Swift and Kotlin bindings](mobile/README.md) built with UniFFI from a task-specific Rust adapter |
| Native Rust | [Blocking Rust client](crates/truman/src/lib.rs) with typed Serde input and output |

```rust
let manifest = std::fs::read_to_string("dist/invoices/manifest.json")?;
let client = truman::Client::new(&manifest, truman::Config::default(), invoices::execute)?;
let run: truman::Run<invoices::Report> = client.run(&batch, "auto")?;
println!("{} found {} duplicates", run.decision.target, run.value.duplicates.len());
```

A default client is local only. Bind a separate policy to each task. In an agent application, expose approved functions and typed arguments to the model. Keep configuration, credentials, routing permissions and result disclosure under app control. A local task result can still contain private data.

## Placement contract

The [router](crates/router/src/lib.rs) runs entirely inside the caller. Both native and browser clients use this Rust implementation. Its inputs are the serialized byte count, optional task-specific work units, current profiles, recent timings, the app policy and the requested placement.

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

The [planner](crates/router/README.md) starts with estimates of base latency, compute per KiB, compute per work unit and upload time. The default local budget is 25 ms. It learns from recent calls in similar size and work buckets, accounts for the shortest browser queue and temporarily avoids endpoints after transient failures. It never probes a remote with customer data. Untried destinations can remain mispriced. Availability comes from the app or the browser's online hint. There is no automatic battery, thermal or network sensing.

Use one client per task and customer session. `run_with_work` supports tasks like route optimization whose cost grows much faster than payload size. `decide_with_work` previews placement. Inspect `diagnostics()` or clear timing history with `reset_history()`. Recreate the native client to replace policy or credentials. The [browser SDK](web/README.md) accepts a token callback.

## Remote execution

An app backend authenticates the customer and issues a short-lived grant for an approved task and destination. The [gateway](crates/gateway/README.md) validates the signature, customer, audience, expiry and digest, applies a per-customer quota and adds the upstream credential. The app owns identity and authorization. Quotas default to per-process counts. Configure the shared Redis backend for multiple replicas, TLS outside loopback and server-only secret storage. Never ship an upstream token to customers.

| Endpoint | Execution and deployment |
| --- | --- |
| [Wasmtime host](crates/host) | `./truman serve` loads the built catalog on 127.0.0.1:8788 with `TRUMAN_TOKEN`. It rejects imports, compiles once and gives each call a fresh instance with 32 MiB linear memory and 500 million fuel units. Up to eight slots per process. |
| [Cloudflare Worker](cloudflare/index.mjs) | `./truman deploy --prebuilt` deploys the catalog with project-local Wrangler and sets `TRUMAN_TOKEN`. Requires cloud credentials and a [configured Worker name](cloudflare/wrangler.jsonc). Uses the platform's Wasm limits and a fresh instance per request. |
| [Native example](crates/host/examples/native.rs) | `cargo run --release --locked -p truman-host --example native` serves the three linked demo functions on 127.0.0.1:8792 with `TRUMAN_TOKEN`. Only for trusted bounded functions. No Wasm sandbox or fuel limit. |

`GET /health` reports the task catalog. `POST /v1/run/<digest>` takes bearer-authenticated JSON and returns `{"ok": value}` or `{"error": message}`. Both directions are capped at 1 MiB. A non-200 status is a transport failure. Callers provide inputs only. These services never accept a client-supplied module, filesystem path or destination.

Choose bounded, reviewed, side-effect-free tasks. Local code and results are under the customer's control. Independently validate authoritative actions on a trusted server. Remote gateways and execution hosts see the submitted data.

## Verification

With the Rust toolchain, rustfmt, Clippy, the Wasm target and Node 24, `npm ci --prefix web` installs development tools. Install Chromium with `web/node_modules/.bin/playwright install chromium --only-shell` or set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`. `./truman test` runs formatting, strict Clippy, workspace tests, a clean consumer build and tamper checks, Chromium against local workerd and the trace inspector with offline replay. CI additionally exercises Redis restart, the mobile Rust bridge and a standalone signed host and gateway. There are separate [mobile tests](mobile/README.md).

With the playground running, `node --test web/playground.test.mjs` verifies routing, result agreement, private mode and offline reload. `node web/measure.mjs target/results.json` records timings and validates every output. Both use generated data and exercise the real Worker when configured. See [methods and results](MEASUREMENTS.md).
