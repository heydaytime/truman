# Embedding Truman in the browser

Publish the browser modules (`index.mjs`, `worker.mjs`, `abi.mjs`) with the app. Serve the generated `dist/manifest.json`, `dist/router.wasm` and named task module together from a trusted location. For the invoice example, the named module is `dist/invoices.wasm`. Use HTTPS or localhost. The browser loads and checks both modules once, then passes the compiled task to a dedicated Web Worker.

```js
import { createTruman } from "./web/index.mjs";

const invoices = await createTruman({
  assets: "/dist/",
  policy: {
    allowed: ["device", "cloudflare"],
    maxRemoteBytes: 64 * 1024,
    localBudgetMs: 25,
  },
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

Keep one client per function while the app is running. Local invocations work offline after initialization. Cold offline launch requires the app to cache its assets, including the worker modules. Each local call gets fresh guest memory. The dedicated worker handles requests sequentially. A timeout terminates that worker and rejects pending calls, so recreate the client before using local execution again. Call `close()` on teardown.

## Deployment boundary

The example Cloudflare Worker and self-hosted server accept a server-managed bearer token for trusted testing. Never publish it in client code. For customer devices, authenticate the user at an application gateway that accepts short-lived app tokens, authorizes the task, and forwards the body to the configured host using its server credential. The example adapters do not implement user identity or issue session tokens. Supply only app-approved origins. The SDK refuses HTTP outside loopback and rejects redirects.

## Integration checks

After building the invoice artifacts from the repository root, the suite runs a browser and a local Cloudflare Worker on ephemeral loopback ports. It uses a random test credential and requires no Cloudflare account.

```sh
cd web
npm ci
npx playwright install chromium --only-shell
npm test
```

An existing Chromium executable can be selected with `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`. Playwright and Wrangler are development dependencies. The browser SDK has no npm runtime dependencies.
