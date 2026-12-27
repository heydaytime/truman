# Truman Box

A box is a small, private computer for one customer's work. It remembers files, starts a fresh program for each request and can call the operations the app grants it. It has no shell or general access to the host. Idle boxes share an engine pool.

A box has a home. A task can have several eligible places to run. For example, an agent can read a private file on a device, compute counts there, and use a tool to send just those counts to the app's backend. Nothing in this model makes a customer's device available to another customer.

## Minimal agent integration

The release includes the ESM package `@truman/box`. Its Node entry point requires Node 24 or newer. The installed SDK has no runtime npm dependencies. A Rust application can embed [truman-box](../crates/box/README.md) without Node.

```js
import { createTruman, sqliteWorkspace, agentTool } from "@truman/box/node";

const host = await createTruman({ workers: 2 });
const box = host.box({
  workspace: sqliteWorkspace("customer.sqlite"),
  policy: { localOnly: true },
  limits: { timeoutMs: 2000, memoryMiB: 32, outputBytes: 4096 },
});
try {
  await box.workspace.write("counts.json", "[20,22]");
  const run = agentTool(box);
  // Register run.name, run.description and run.inputSchema with the model.
  const reply = await run.execute({
    code: 'const [a,b]=JSON.parse(read("counts.json"));write("total",String(a+b));console.log(a+b)',
  });
  console.log(reply.output); // "42"
  console.log(await box.workspace.readText("total")); // "42"
} finally {
  await box.close();
  await host.close();
}
```

Choose the workspace from the authenticated account. The model supplies only code. `box.run(code, options)` returns a full receipt with revision, decision, calls and elapsed time. The agent adapter exposes only printed output. Keep the host alive across requests. Close handles to release resources. Use `box.destroy()` to delete a workspace logically, including its snapshots.

The [application example](examples/application.mjs) runs two placements, a real loopback server and a local agent. Its timing estimates are illustrative. The [tests](test/application.test.mjs) check exactly which bytes cross the boundary, the device-only rule, cancellation and failure without replay.

## Choose the API

| API | State and responsibility |
| --- | --- |
| `new Planner(router)` | Runs the [Rust planner](../crates/router/PLANNER.md) on metadata. No program or network I/O. |
| `host.task(handlers, options)` | Selects and reserves one eligible implementation, runs it and reports what was sent. One task per operation and customer session. |
| `host.sandbox(options).evaluate(code, options, files)` | Starts with a staged map of files. Returns a new map. Keeps no file state between calls. |
| `host.box({workspace, tools, limits, policy})` | Serializes runs on that handle and commits files atomically after a successful program. |
| `agentTool(box, allowedToolNames)` | Creates one model-facing tool with a fixed set of grants. |
| `BoxClient` or `ServiceBinding` | Lets a trusted backend invoke a private server or Cloudflare. |

## Place a task

Register real implementations of the same operation. Put stable, frequently used logic in a signed Rust task. Use a script when the program needs to change at runtime. Here the app already has its verified task module, task digest and a callback that requests a short-lived grant for the selected destination.

```js
import { workerHandler, remoteHandler } from "@truman/box/node";

function makeTask(host, wasm, digest, origin, grant, workUnits) {
  const local = workerHandler({
    target: "device", implementation: "wasm", local: true,
    memoryMiB: 64, slots: 2, baseMs: 1, msPerUnit: 0.3,
  }, wasm);
  const home = remoteHandler({
    target: "home", implementation: "wasmtime", local: false,
    memoryMiB: 64, baseMs: 12, msPerUnit: 0.02, uploadMbps: 20,
  }, { origin, digest, token: grant });
  return host.task([local, home], {
    workUnits,
    policy: { maxRemoteBytes: 16384, deadlineMs: 3000 },
  });
}

// The app can call task.run(input), task.run(input, { target: "device" }),
// or task.batch(inputs, 2) for at most two concurrent independent calls.
```

- `verifiedModule(bytes, digest)` checks bytes against a digest from a trusted release. Use the [release verifier](../crates/cli/README.md) to authenticate that release. Worker tasks receive a fresh Wasm instance. Only register reviewed import-free modules. The browser's WebAssembly engine does not implement Truman's server-side Wasmtime fuel budget.
- For another location, add a handler for the same operation. The same gateway protocol works with a self-hosted backend and the Cloudflare catalog. A task requests a credential only for its selected remote. Keep upstream credentials on servers.
- Supply an estimate of useful work, for example the number of query-vector pairs. Tune profiles on representative devices. A handler's `resources()` may report free CPUs, GPUs, slots, memory, warmth, availability and queue delay. It must use local information if routing must happen without network traffic. The planner cannot make an arbitrary algorithm parallel or translate a CPU program into a GPU kernel.
- Use `localOnly`, `allowedTargets`, `allowedImplementations`, `deadlineMs`, `maxCostMicros` and `maxRemoteBytes` to constrain placement. Choose `latency`, `cost` or `preferLocal` as the objective. An exact pin that violates policy fails. A failed job is never silently run a second time.
- App estimates drive the first call. Successful calls can update later estimates. `diagnostics()` and `resetHistory()` inspect or clear the task's bounded in-memory history. A task does not send speculative probes. A destination with stale estimates can remain mispriced. Reset after a major network change.
- The receipt counts serialized input bytes, excluding transport headers and replies. Cost and deadline admission use estimates. Enforce actual timeouts, budgets and authorization in the handler too. Each task owns its own reservations. Enforce shared capacity at the server or common executor.

## Give an agent a tool

`taskTool(task, description, project)` turns an approved task into a tool. Its projection must check the input and construct the exact payload authorized for disclosure. The [example](examples/application.mjs) allows a bounded array of unsigned counts, supplies the program itself and rejects arbitrary text. A projection limits the shape of data. If even encoded values are sensitive, grant only local tools. Never treat the model's output as authority to take an action.

The [script API](ENGINE.md) provides file operations, printed output and explicit tool calls. There is no default outbound access. The optional [Node HTTPS tool](HTTP.md) requires a host allowlist. External side effects can survive a failed file commit. Use operation identifiers for write tools. See the [workspace contract](WORKSPACE.md) for failure, concurrent changes, snapshots, forks, archive verification and deletion.

## Browser

```js
import { createTruman, browserWorkspace } from "@truman/box/browser";
const host = await createTruman({ assets: new URL("/truman/", location.origin) });
const box = host.box({
  workspace: await browserWorkspace("account-session"),
  policy: { localOnly: true },
});
```

Serve the package's `router.wasm`, `quickjs.wasm` and `browser-worker.js` together. With native ESM the default asset directory is the SDK module directory. Initialization verifies all three assets and retains the worker code in a blob URL. The script host and `host.workerHandler(profile, wasm)` can then start new workers offline. Close the host to revoke the URL. Load any task module the application needs before going offline. Offline reload of the entire app still requires the app to cache its own shell and assets.

The default worker path needs a content security policy that permits blob workers and WebAssembly. An explicit `workerURL` uses an application-controlled URL instead. In that mode the app controls integrity and offline caching of its worker script. Isolate each account's storage and clean it up on sign-out as required. IndexedDB can be evicted by the browser.

## Private server

The [private service](SERVER.md) binds to loopback, uses per-tenant credentials and stores named boxes in SQLite. A `BoxClient` can open a named box or evaluate a single disposable job. `scriptHandler(profile, {client})` places a stateless job on a registered destination. It sends the complete program and input. The only staged file is `input.json`. The result contains only the printed output. Use `scriptHandler(profile, {sandbox})` for a local implementation. Both receive only the explicitly submitted data.

## Cloudflare

Use the [ordinary Worker](../cloudflare/index.mjs) for tasks shipped with the application. It selects a bundled Wasm module by digest and gives each invocation fresh Wasm memory. No Dynamic Worker is created.

The script service below is for runtime-supplied JavaScript. Its V8 path calls `.load()` for each execution, including automatic V8 selections. See [creation pricing](https://developers.cloudflare.com/dynamic-workers/pricing/). The latency profile has no creation fee configured. Pin QuickJS to exclude this expense and omit V8 candidates from the outer router when fresh Dynamic Workers are disallowed. Registering a V8 binding explicitly opts into that path. A workspace owner ID is separate from a loader cache ID.

The [local benchmark](../STACK-MEASUREMENTS.md#ordinary-workers-and-dynamic-loading-on-local-workerd) uses stable IDs only for known pure functions with immutable code and configuration. A cached isolate can retain mutable globals across calls. The general script sandbox must keep those globals separate.

The [private service](cloudflare/worker.mjs) has no HTTP handler. An authenticated application Worker can call it through a [service binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/) named `TRUMAN`. The customer app must authorize and map the caller to a stable opaque ID, unique across all apps sharing the service. Any app holding the binding has full authority over this namespace. Do not pass an ID chosen by a guest or an unauthenticated request.

```js
const answer = await env.TRUMAN.evaluate({
  code: 'console.log(JSON.parse(read("input.json")).value * 2)',
  input: { value: 21 },
});
await env.TRUMAN.run(owner, 'write("answer","42")', { metered: true });
const read = await env.TRUMAN.run(owner, 'console.log(read("answer"))', { implementation: "v8" });
```

`evaluate` returns `{output, decision}`. `run` uses one SQLite-backed Durable Object per owner and returns a full receipt. `destroy(owner)` deletes the owner's files and snapshots. Both script methods accept `{ implementation?, workUnits?, metered? }`. The service grants no host tools. Each script runs at the storage location. The inner decision's `local` field is relative to that location.

The deployed profile uses QuickJS for an unclassified program. For a supplied `workUnits` estimate it switches to V8 near 55,000 integer steps, [calibrated](bench/calibrate.mjs) from the historical [loop measurements](../eval/stack/edge.json) comparing QuickJS against fresh V8. The crossover does not apply to bundled code or reusable Workers. Different work needs its own calibration. Source length does not predict runtime. Use `metered: true` to require interpreter metering. An incompatible V8 pin fails.

To add this service as a candidate in the application's outer router, use `bindingClient(env.TRUMAN, "v8")` or `bindingClient(env.TRUMAN, "quickjs")` from `@truman/box/cloudflare` as the client in `scriptHandler`. Set `local: false` and use the matching implementation. The adapter checks the returned decision. Cancelling an RPC stops the caller's wait and cannot undo a remote commit.

A fresh [Dynamic Worker](https://developers.cloudflare.com/dynamic-workers/api-reference/) runs V8 without the parent's bindings and with outbound access disabled. The platform enforces [CPU and subrequest limits](https://developers.cloudflare.com/dynamic-workers/usage/limits/). A hard interpreter fuel or heap requirement needs QuickJS. Neither engine gives a script a host filesystem. See [measurements](../STACK-MEASUREMENTS.md) for the performance decision and its limits.
