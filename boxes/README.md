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

The private script service runs runtime-supplied JavaScript in QuickJS by default. Automatic selection cannot create a Dynamic Worker. If QuickJS cannot meet the deadline or resource constraints, the call fails. Regular request, CPU and storage charges can still apply.

A direct binding call must supply both `implementation: "v8"` and `allowDynamicWorker: true` to request a fresh Dynamic Worker. A V8 pin alone is rejected, including pins from older clients. Each authorized invocation uses `.load()` and can incur a [creation fee](https://developers.cloudflare.com/dynamic-workers/pricing/). A workspace owner ID is separate from a loader cache ID.

The [local benchmark](../STACK-MEASUREMENTS.md#ordinary-workers-and-dynamic-loading-on-local-workerd) uses stable IDs only for known pure functions with immutable code and configuration. A cached isolate can retain mutable globals across calls. The general script sandbox must keep those globals separate.

The [private service](cloudflare/worker.mjs) has no HTTP handler. An authenticated application Worker can call it through a [service binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/) named `TRUMAN`. The customer app must authorize and map the caller to a stable opaque ID, unique across all apps sharing the service. Any app holding the binding has full authority over this namespace. Do not pass an ID chosen by a guest or an unauthenticated request.

```js
const answer = await env.TRUMAN.evaluate({
  code: 'console.log(JSON.parse(read("input.json")).value * 2)',
  input: { value: 21 },
});
await env.TRUMAN.run(owner, 'write("answer","42")', { metered: true });
const read = await env.TRUMAN.run(owner, 'console.log(read("answer"))');
```

`evaluate` returns `{output, decision}`. `run` uses one SQLite-backed Durable Object per owner and returns a full receipt. `destroy(owner)` deletes the owner's files and snapshots. Both script methods accept [ServiceOptions](src/binding.ts). The service grants no host tools. Each script runs at the storage location. The inner decision's `local` field is relative to that location.

`workUnits` supplies a timing estimate calibrated on a specific [integer recurrence](../eval/stack/edge.json). It cannot authorize paid execution. Use `metered: true` to require interpreter metering. An incompatible V8 pin fails.

For an outer task use `scriptHandler` with `local: false` and a matching `bindingClient(env.TRUMAN, "quickjs")` or `bindingClient(env.TRUMAN, "v8")`. The V8 client passes the paid opt-in on invocation. The SDK excludes its handler from automatic choices, including target-only pins. A task caller must select `implementation: "v8"` explicitly. Call the client directly only when that expense is authorized. Cancelling a call cannot undo a remote commit.

The Box planner prices candidates with the `dynamic-worker` capability at a minimum of 2,000 micro-USD per call. A batch counts each input. Set `policy.maxCostMicros` to limit the estimated cost of a task or batch before dispatch. This estimate covers the creation fee at the marginal rate and ignores included quotas. It does not cap total account spending, requests, CPU or storage.

A fresh [Dynamic Worker](https://developers.cloudflare.com/dynamic-workers/api-reference/) runs V8 without the parent's bindings and with outbound access disabled. The platform enforces [CPU and subrequest limits](https://developers.cloudflare.com/dynamic-workers/usage/limits/). A hard interpreter fuel or heap requirement needs QuickJS. Neither engine gives a script a host filesystem. See [measurements](../STACK-MEASUREMENTS.md) for the performance decision and its limits.
