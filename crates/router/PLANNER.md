# Choosing an implementation

An application registers a set of implementations for **one operation**. Each implementation has a destination, a resource profile and a list of capabilities. The planner chooses where to run it, which implementation to call, and how many independent lanes to use. The application decides which versions produce equivalent results, which inputs may leave the device and whether the work can be split safely.

Pass this request to `./truman plan` on stdin, `host.planner.plan(request)` in TypeScript or `truman_router::planner::plan(&request)` in Rust. Supply metadata only. The task input stays with the caller until an eligible destination is chosen.

```json
{
  "bytes": 8192,
  "workUnits": 12,
  "maxParallelism": 4,
  "requiredCapabilities": ["vector"],
  "policy": {
    "allowedTargets": ["device", "home"],
    "maxRemoteBytes": 65536,
    "maxCostMicros": 100,
    "deadlineMs": 50
  },
  "candidates": [
    {
      "target": "device",
      "implementation": "native",
      "local": true,
      "capabilities": ["vector"],
      "memoryMiB": 128,
      "requiredMemoryMiB": 64,
      "cpus": 4,
      "slots": 4,
      "maxParallelism": 4,
      "msPerUnit": 3
    },
    {
      "target": "home",
      "implementation": "cuda",
      "local": false,
      "capabilities": ["vector"],
      "memoryMiB": 1024,
      "gpus": 1,
      "requiredGpus": 1,
      "baseMs": 15,
      "uploadMbps": 100,
      "costMicros": 25,
      "msPerUnit": 0.5
    }
  ]
}
```

Here memory limits the device to two lanes. Its six units per lane take an estimated 18 ms. The remote needs more than 21 ms including upload. The decision includes `target`, `implementation`, `local`, `parallelism`, `estimatedMs`, `estimatedCostMicros`, `measured`, `reason` and an array of `rejected` candidates with reasons. Planning reports the reasons when every candidate is ineligible. The CLI prints a decision directly or exits with an error. No probes or retries occur.

When using the [low-level router Wasm](README.md) directly, wrap the same request as `{"plan": request}`. That ABI returns `{"ok": decision}` or `{"error": message}`.

## Ranking alternatives

`truman_router::planner::choices(&request)` returns a read-only planning snapshot. Send `{"choices": request}` to the same Wasm module for `{"ok": {"selected": decision, "options": [...]}}` or the usual error. The catalog's placement API is separate.

- `selected` and `options[0]` both equal the ordinary plan. Use `selected.rejected` for the shared rejection list. Other entries leave `rejected` empty to keep the response bounded.
- For `latency`, each eligible target and implementation pair appears once, with its best feasible lane count. The planner applies pins, permissions, capacity, deadlines and price limits before ranking. The example above offers two lanes on `device/native` and one on `home/cuda`. A 19 ms deadline removes the remote option.
- For `cost` and `preferLocal`, only the ordinary winner is offered. A request with no eligible candidate returns an error. Choosing a plan reserves no resources and runs no job.
- For a batch with a known invocation count, `batch_choices(&request)` or `{"choices": request, "rankWidths": true}` exposes each admissible lane count to a latency selector. A set over 128 options is rejected. The Box SDK checks the exact target, implementation and lane count again after scoring. See [learned routing](../../learning/README.md).

## Rules

- A batch can supply `invocations` for the number of independent calls and `largestInputBytes` for its largest element. Its `bytes` still counts the **entire** transfer. Per-call limits apply to the largest element, base latency repeats for each wave of calls and per-call charges apply to every item. Leave these fields out when splitting a single input into lanes. Batch measurements must have the same invocation count to be reused.
- Only the application controls registration, policy, timing measurements and resource reports. Use one stable target name per location. All implementations of the same target must agree on locality. Keep `local` false whenever invoking the handler discloses input outside the allowed local boundary. Count the complete outgoing payload in `bytes`, including any program or files it needs. Metadata accepts nonnegative JS-safe integers, even when an executor accepts a larger payload than the router's 1 MiB JSON envelope.
- Supply `policy.localOnly: true` to prohibit remote execution even with empty inputs. Omitted allowlists allow registered choices. Empty `allowedTargets` or `allowedImplementations` deny all. `target` and `implementation` in the request are independent exact pins. Omit both for automatic selection. Pins must satisfy all policy, capability and availability checks. A candidate can set `available: false` or `maxInputBytes` to refuse work.
- `slots`, `cpus`, `gpus` and `memoryMiB` describe the capacity available to the job. Zero capacity can drain a host. Each lane consumes one slot, `requiredCpus`, `requiredGpus` and `requiredMemoryMiB`. CPU, slot and required memory counts default to one, GPU counts to zero. The planner enumerates lane counts up to the minimum of those capacities, `workUnits` and **both** `maxParallelism` values. Parallelism defaults to one and has an upper bound of 256. Register at most 128 candidate pairs. A GPU profile requires a real GPU handler supplied by the host.
- `workUnits` defaults to one. A lane's estimate is its `baseMs`, plus `startupMs` when cold, `msPerUnit` times the rounded-up work per lane, `msPerKiB` times the mean input KiB per lane and `shardMs` for each extra lane. All default to zero, so profile every meaningful cost. `warm` defaults to false. Add `queueMs` and a single remote upload at `uploadMbps` (default 20). Price each lane using `costMicros` plus `microsPerMs` times the lane estimate. Add `microsPerUnit` once per work unit. One micro is one millionth of the application's currency.
- `deadlineMs` and `maxCostMicros` exclude estimates that exceed either limit. With any explicit price cap, a metered handler (positive `microsPerMs`) without a positive estimated time charge is also ineligible, even when it has fixed fees. Supply a timing estimate before admitting that handler under a cap. Predictions cannot guarantee billing or completion time. Enforce physical limits, cancellation, quotas and real timeouts at execution too. The `objective` is `latency` by default. `cost` prioritizes price. `preferLocal` selects an eligible local implementation whenever possible. Ties prefer fewer lanes then lexical identifiers after considering latency, cost and locality.
- Optional `history` contains up to 64 earned successful samples, oldest first, scoped to the operation and owner. Store `target`, `implementation`, `bytes`, `workUnits`, `warm`, `parallelism`, `elapsedMs` excluding queue and transfer and `finishedMs` relative to a monotonic session clock. Supply `nowMs` on that clock. Once two samples match the candidate, lane count, warmth, and power-of-two byte and work buckets, the median of up to five recent measurements replaces the lane estimate. Byte buckets start at 1 KiB. `ttlMs` defaults to 300000. Zero disables learning.

The native and TypeScript dispatchers retain at most five timings per matching bucket before applying the global limit of 64. A stream of small jobs can then update its estimates without repeatedly evicting the history of a slower destination. TypeScript script runs also need the same application-supplied workload name. Unclassified scripts never train the planner.

## Native execution

The [dispatcher example](../truman/examples/dispatch.rs) registers a real Rust operation. `Dispatcher::run` serializes once and counts the same input bytes the selected callback receives. `run_bytes` passes an existing byte slice. `preview` reserves nothing. Each run replans under a lock and reserves capacity shared across all handlers for that target in the dispatcher. Pass fresh snapshots with `refresh`, excluding reservations managed by this dispatcher. Busy, failed and unsupported requests return errors without replay. Application code can call `Execution::parallel_map` for ordered, independent items and `remaining_ms` to configure host timeouts.

Use `preview_choices` to inspect alternatives. To rank a real call, pass a closure to `run_with_selector` or `run_bytes_with_selector`. This example observes the available options and keeps the default.

```rust
let result = dispatcher.run_with_selector(&input, options, |choices| {
    observe(&choices.options);
    Ok(0)
})?;
```

The selector receives only the plan metadata for the serialized input. It runs once without the reservation lock and returns a zero-based index or an error. Its time counts toward the deadline. Before reserving, the dispatcher checks the current resources, estimates and remaining time under the lock. It matches the chosen target, implementation and lane count even if their rank changed. An invalid index, expired deadline or vanished option fails the call before any handler runs. Keep the selector bounded since it cannot be interrupted by the dispatcher.

The [portable neural model](../truman/src/compact.rs) can score the whole offered set in this closure. The [vector demo](../../demos/vector/README.md) checks a live CPU/GPU decision against both implementations using generated vectors. A regular dispatch never performs this comparison.

Registered native handlers execute with application privileges. They must cooperate with cancellation and enforce their own memory and I/O limits. Reservations are local to one dispatcher. Separate dispatchers and processes require host-side admission control. Only successful timings train the session, after subtracting estimated transfer and queue overhead. A shorter sample is ignored. Reset with `reset_history` on large changes in the execution environment.
