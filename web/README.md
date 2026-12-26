# Embedding Truman in the browser

Publish the browser modules (`index.mjs`, `worker.mjs`, `abi.mjs`) with the app. Serve each generated task directory together from a trusted location. For invoices, `dist/invoices/` contains `manifest.json`, `router.wasm` and `invoices.wasm`. Use HTTPS or localhost. The browser loads and checks both modules once, then passes the compiled task to a dedicated Web Worker.

```js
import { createTruman } from "./web/index.mjs";

const invoices = await createTruman({
  assets: "/dist/invoices/",
  policy: {
    allowed: ["device", "cloudflare"],
    maxRemoteBytes: 64 * 1024,
    localBudgetMs: 25,
  },
  adaptive: { enabled: true, sampleDevice: false },
  device: { baseMs: 1, msPerKiB: 0.3 },
  remotes: [{
    name: "cloudflare",
    url: "https://compute.example.com",
    token: signal => app.getComputeAccessToken({ signal }),
    baseMs: 40,
    msPerKiB: 0.02,
    uploadMbps: 20,
  }],
});

const { value, decision } = await invoices.run(batch);
const local = await invoices.run(privateBatch, "device");
const custom = await invoices.run(batch, ({ bytes }) =>
  bytes < 1024 ? "device" : "auto"
);
invoices.close();
```

The app supplies `batch`, `privateBatch` and the access-token function. Omit `remotes` for a standalone local client. Set `policy.allowed` to `["device"]` for functions whose inputs must stay local regardless of caller preferences. The SDK takes a copy of this policy. A custom selector receives the UTF-8 byte count and public target profiles, and the Rust router checks the returned placement against the original rules.

Profiles describe estimated execution time. The remote base should include network latency. The router accounts for uploading the input separately. Remote availability defaults to the browser's online hint. A boolean or synchronous `available: () => boolean` on any profile can supply the app's own signal, including reachability of a private server. Failed calls are never retried elsewhere.

The [shared planner](../crates/router/README.md) learns from completed calls and accounts for pending browser work. Use `invoices.decide(bytes, "auto")` to preview placement without sending the payload, `invoices.diagnostics()` to inspect observations, and `invoices.resetHistory()` to clear them. For a fixed baseline use `adaptive: { enabled: false }`. Enable `sampleDevice` only when the app can afford to run cold tasks locally.

For work that scales independently of payload size, pass a synchronous `workUnits(input, bytes)` callback and set `msPerUnit` on target profiles. The callback runs after serialization. Its result must be a positive 32-bit unsigned integer. For previews, supply the same work units as the third argument to `decide`. A custom placement callback also receives these units alongside the real byte count.

Keep one client per task and customer session. Local calls work offline after initialization. Cold offline launch requires caching all app assets, including worker modules. The [playground service worker](../examples/playground/offline.js) caches an explicit list of static assets for a single build.

## Concurrency and cancellation

`localWorkers` defaults to 1 and accepts 1 through 8. Each worker processes calls sequentially and the SDK picks the one with the fewest outstanding calls. More workers increase startup and memory costs. `maxInFlight` defaults to 64 and accepts 1 through 1024. Each client counts local, queued and remote calls together. At capacity `run` rejects with the exported `TrumanBusyError` before serializing data, calling a token provider or selecting a destination. Use a small limit on memory-constrained devices and coalesce obsolete requests in the app.

```js
const controller = new AbortController();
const result = invoices.run(batch, "auto", { signal: controller.signal });
controller.abort();
try {
  await result;
} catch (error) {
  if (error.name !== "AbortError") throw error;
}
```

`timeoutMs` defaults to 10,000. It bounds startup fetches and worker initialization, then gives each invocation its own deadline including queueing, token acquisition and transport. Browser timers can be delayed by synchronous application code or a suspended tab. The SDK rejects expired calls with `TimeoutError`, skips queued work on cancellation and discards a worker interrupted during execution. Subsequent local calls can start a replacement worker. Cache the worker modules for recovery while offline.

Caller cancellation rejects with the signal's reason and does not train timing history. `close()` cancels queued and running calls and prevents further use. A token provider should honor the supplied signal. The SDK stops waiting even if the provider ignores it and never uploads using a late grant. Cancelling a network request cannot recall bytes already sent or guarantee that a server stopped processing. No interrupted call is replayed.

Each local invocation gets fresh guest memory by default. For reviewed, stateless code only, `reuseInstance: true` keeps a Wasm instance per worker for this client. This can reduce allocation pressure during sustained bursts. Guest memory and globals can persist between calls, so never share clients across customers. A trap discards the instance.

## Deployment boundary

By default the asset origin is trusted to supply the manifest. To pin both executable modules, embed `manifest.json` from an independently verified release in the application bundle and pass its contents as `trustedManifest` to `createTruman`. Both `digest` and `routerDigest` must be lowercase SHA-256 hex strings. A mismatch rejects initialization before requesting either module. The SDK also hashes the actual bytes before compiling each module. Fetching pins from the same mutable endpoint would forfeit the extra check.

The [customer gateway](../crates/gateway/README.md) accepts short-lived grants from the application backend and forwards authorized calls. Obtain the grant using the signed-in session. Keep the upstream service credential on the server. Supply only app-approved origins. The SDK refuses HTTP outside loopback and rejects redirects.

## Integration checks

After running `./truman build` from the repository root, the suite runs a browser and a local Cloudflare Worker on ephemeral loopback ports. It uses a random test credential and requires no Cloudflare account.

```sh
cd web
npm ci
npx playwright install chromium --only-shell
npm test
```

An existing Chromium executable can be selected with `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`. Playwright and Wrangler are development dependencies. The browser SDK has no npm runtime dependencies.
