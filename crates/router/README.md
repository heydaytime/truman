# Local placement and learning

The planner is a pure function. Each Rust or browser client owns its timing history. It learns only from work the app requested. It never sends a second copy to test another endpoint or automatically replays a failed call.

To select the implementation and concurrency as well as the destination, see the [resource planner](PLANNER.md). It uses the same Wasm artifact with a distinct request and has an optional [native dispatcher](../truman/examples/dispatch.rs).

## Configuration

```json
{
  "adaptive": {
    "enabled": true,
    "sampleDevice": false,
    "ttlMs": 300000,
    "cooldownMs": 30000
  }
}
```

These are the defaults. Use `{"adaptive":{"enabled":false}}` for fixed profiles, without timing history, queue adjustment, sampling or cooldown. Hard permissions and availability still apply.

1. Filter out unavailable and unauthorized targets. Always use the serialized input size for the transfer estimate and upload limit. A pin can only select an eligible target.
2. For cold estimates, add the profile's `baseMs`, `msPerKiB × inputKiB`, `msPerUnit × workUnits` and upload time. Work units are optional positive integers up to 4,294,967,295. Choose a task-specific measure, such as search states. For Rust use `client.run_with_work(&input, "auto", units)` or `client.decide_with_work(bytes, "auto", units)`. Browser clients take a `workUnits(input, bytes)` callback and support `client.decide(bytes, "auto", units)`. Omitting work units contributes zero to the estimate.
3. With two or more fresh successful observations, substitute the median of the latest five for that target and workload bucket. Input size rounds up to the next power of two with a 1 KiB minimum. Work units round independently, with omitted units in a separate bucket. All placements, including pins, can supply observations.
4. For a serialized browser worker, multiply the local estimate by one plus the number of outstanding device calls. Calls that waited behind others cannot train the idle-time estimate. The approximation assumes comparable tasks in the queue. Native calls have no shared worker queue.
5. `auto` keeps eligible tasks within the configured local budget on the device. Otherwise it chooses the lowest estimated duration, preferring the device on a tie. Opting into `sampleDevice` uses eligible, unqueued automatic calls locally until a fresh device median exists for that bucket. Sampling is disabled when `ttlMs` is zero. Exact pins and `preferDevice` bypass sampling.
6. A transient remote failure, such as an HTTP 503, makes that remote ineligible on subsequent automatic calls until cooldown expires, an explicit call succeeds, or the event leaves history. Pins still check all hard rules. Authentication and task errors never train the estimator. A failed call returns its error to the app.

Hold a client for one task, user and device context. Use `diagnostics()` to inspect a copy of the latest 64 observations across destinations. Each contains the target name, byte count, optional work units, finish time in monotonic milliseconds since client creation and elapsed milliseconds. A null duration denotes a transient failure. Expired observations remain visible until eviction but no longer influence timing. Reset on major network or device changes with Rust `reset_history()` or browser `resetHistory()`. Calls in flight during a reset cannot repopulate that session's history. Keep diagnostics private because sizes and timings can reveal usage patterns.

## Deterministic evaluation

Run `cargo run --locked -p truman-router --example replay` from the workspace root. [The trace fixtures](examples/replay.rs) provide synthetic latencies for both destinations. Only the chosen execution time becomes visible to the next decision. No wall-clock benchmark or extra network request is involved.

Mean synthetic milliseconds over 120 calls per trace, one second apart. The hand-written rule sends inputs of 64 KiB or larger to the server. Static uses the configured profiles. Sampled enables adaptive routing and device sampling. Oracle picks the faster destination using both actual durations in advance, ignoring the local preference.

| Trace | Local only | Size rule | Static | Adaptive | Sampled | Oracle |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Matched profiles | 67.00 | 50.33 | 21.00 | 21.00 | 25.60 | 21.00 |
| Slow device | 90.00 | 90.00 | 90.00 | 27.17 | 27.17 | 25.00 |
| Slow network | 40.00 | 200.00 | 200.00 | 45.33 | 45.33 | 40.00 |
| Device recovers | 52.00 | 52.00 | 52.00 | 21.88 | 21.88 | 19.50 |
| Unseen better server | 18.00 | 18.00 | 18.00 | 18.00 | 18.00 | 3.00 |
| Unseen better device | 12.00 | 12.00 | 90.00 | 90.00 | 12.00 | 12.00 |

Learning helps when the selected destination underperforms its profile. An untried alternative can stay invisible. Local sampling can discover a fast device at the cost of slower calls when the remote profile is already correct. The 25 ms local preference intentionally gives up some latency wins. The router never uploads data merely to discover a faster server. These fixtures isolate decision quality, excluding SDK overhead, concurrency, energy and actual hardware variation.
