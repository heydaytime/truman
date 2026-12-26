# Truman

Truman lets an app run a customer's own computation on their device, a self-hosted server or Cloudflare. The app chooses the destinations it trusts. A local Rust router picks one for each call. Devices never register as workers or take jobs from other customers.

[Plain-English guide (HTML)](GUIDE.html) · [Full stack measurements](STACK-MEASUREMENTS.md) · [Box SDK](boxes/README.md) · [Policy and placement](crates/router/PLANNER.md) · [Deployment and rollback](deploy/README.md)

Start with a **task** when you know the computation. Start with a **box** when an agent needs to write a short program, work on private files and come back later. An app can keep a box on the device while giving the agent a tool that sends only approved inputs to a backend. A thousand idle boxes can share one worker pool.

## Choose a layer

| Need | Entry point | What the application supplies |
| --- | --- | --- |
| Execute one compiled function | [Rust engine](crates/engine/src/lib.rs) or [catalog task](#embed-a-task) | Trusted native function or verified import-free Rust/Wasm module |
| Choose an implementation and location | [Resource planner](crates/router/PLANNER.md), [Rust dispatcher](crates/truman/examples/dispatch.rs), [TypeScript Task](boxes/README.md#place-a-task) | Approved handlers, constraints, capacity, estimates and a work measure |
| Run a disposable program | [Sandbox](boxes/ENGINE.md) or [Rust sandbox](crates/sandbox/README.md) | Script, explicit staged files, tool grants and limits |
| Give an agent a private computer | [Box](boxes/README.md) or [Rust Box](crates/box/README.md) | One customer workspace and the operations the app authorizes |
| Operate a backend | [Task gateway](crates/gateway/README.md), [private Box server](boxes/SERVER.md) or [Cloudflare binding](boxes/README.md#cloudflare) | Customer identity, authorization and deployment policy |

The catalog includes [agent trace analysis](examples/triage/src/lib.rs), [invoice matching](examples/invoices/src/lib.rs) and [exact route planning](examples/itinerary/src/lib.rs). The same Rust source runs natively on Apple, Android and Rust clients and as WebAssembly in the browser, on Wasmtime and on Cloudflare. An optional [vector search example](demos/vector/README.md) runs equivalent CPU and GPU implementations. Compiled tasks and the Rust Box run without Node. Node hosts the optional private Box server and JavaScript SDK.

The [application example](boxes/examples/application.mjs) runs a local task, an authenticated server task and an agent with a restricted tool. The [pilot](PILOT.md) and [earlier measurements](MEASUREMENTS.md) cover the catalog clients.

## Routing experiment

The [experimental router](learning/README.md) can score allowed choices in shadow mode, learn from completed jobs, practice with checked synthetic inputs and remember a machine's performance. The [clip lookup example](boxes/examples/learned-routing.mjs) learns when to scan a list and when to build an index. A portable model runs in Rust or JavaScript. Node can also run a project-specific network in process or ask a PyTorch worker to train in the background on CUDA, Metal or CPU.

Rust still chooses by default. With an explicit cost cap, it now rejects a time-metered route without a positive estimate for the time charge. See the [interactive report](eval/routing/REPORT.html) and [reproducible measurements](eval/routing/README.md) for cold starts, new workloads, CPU/GPU decisions and failures.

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

A signed build supports `./truman bundle`, which assembles the platform-specific CLI, Wasmtime host, gateway, Rust Box executable, signed task catalog, notices and both SDK archives. The CLI binary in that archive directly supports package verification. The repository launcher orchestrates builds and deployments.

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

## Catalog client placement

The browser, mobile and typed Rust catalog clients provide a device budget and approved remote origins for a single packaged task. For CPU and GPU choices, parallel batches, multiple implementations, capabilities, cost and hard placement constraints, use the [resource planner](crates/router/PLANNER.md). The two request types are distinct.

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

With the Rust toolchain, rustfmt, Clippy, the Wasm target, Node 24 and Python 3.11+, install development dependencies with `npm ci --prefix web` and `npm ci --ignore-scripts --prefix boxes`. Install Chromium with `web/node_modules/.bin/playwright install chromium --only-shell` or set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`. `./truman test` runs formatting, strict Clippy, workspace tests, a clean consumer build, tamper checks, cross-language SQLite tests, CPU checks, routing evidence checks, Chromium and local workerd. It creates a new development catalog. Run it before signing. Set `TRUMAN_TEST_PYTHON` to an interpreter with PyTorch and NumPy for training and service tests. CI additionally exercises Redis restart, the mobile Rust bridge and a standalone signed host and gateway. There are separate [mobile tests](mobile/README.md) and [GPU checks](demos/vector/README.md).

With the playground running, `node --test web/playground.test.mjs` verifies routing, result agreement, private mode and offline reload. `node web/measure.mjs target/results.json` records timings and validates every output. Both use generated data and exercise the real Worker when configured. See [methods and results](MEASUREMENTS.md).
