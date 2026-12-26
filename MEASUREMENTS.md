# Where Truman helps

Keep data where it starts when the device has capacity. With one browser worker and six simultaneous route searches, sharing the load with a local server cut median completion time on Linux from 51.7 to 27.0 ms. Giving the browser six workers got to 13.3 ms without sending a byte. **We have no evidence of a general 10× advantage over a well-tuned local implementation.**

A product that knows it will always run locally gains little from the planner. The case for Truman is an app that sometimes needs a server and wants one reviewed task, a hard device-only option, offline execution and an observable decision per call. The automatic policy needs workload estimates and does not find every faster destination.

## Pilot workload

The [agent trace evaluation](PILOT.md) compares a direct JavaScript implementation, sequential and parallel local Truman execution, and a live Cloudflare request. The rest of this document preserves the earlier two-task measurements, which predate the third task and the client cancellation changes.

## Browser runs

Each cell is median / p95 wall time in milliseconds. A burst ends after all six results arrive. Lower is better. The direct baselines run the same Wasm in Web Workers with serialization and result decoding, bypassing placement. The server column pins all requests to Wasmtime through the local customer gateway on the same computer.

| Six simultaneous requests | Direct, 1 worker | Auto, 1 worker | Server | Direct, 6 workers | Auto, 6 workers |
| --- | ---: | ---: | ---: | ---: | ---: |
| Linux · 16 stops | 51.7 / 67.5 | 27.0 / 60.9 | 21.0 / 94.4 | 13.3 / 67.9 | 16.1 / 45.1 |
| Linux · 10,000 invoices | 53.4 / 72.3 | 52.8 / 79.0 | 156.2 / 184.3 | 25.2 / 38.7 | 28.6 / 35.7 |
| Studio · 16 stops | 28.1 / 29.0 | 23.2 / 24.1 | 16.9 / 27.0 | 5.1 / 5.4 | 5.3 / 5.5 |
| Studio · 10,000 invoices | 27.8 / 29.3 | 27.9 / 30.1 | 36.1 / 37.4 | 9.1 / 9.4 | 9.0 / 9.9 |

On Linux, one-worker auto sent 58 of 126 route requests to the server and six-worker auto sent six. Both kept all invoice calls local. On Studio the corresponding route counts were 21 and zero, and invoice counts were two and zero. These mixed results include the cost of the scheduler. The two tasks have different bottlenecks. A 16-stop search sends only 264 bytes and does exponential work. A 10,000-invoice call sends 606,684 bytes.

### One request at a time on Studio

Cloudflare includes the real Worker, network round trip and local customer gateway. The choice to use a gateway affects these times. They are end-to-end measurements for this app and network, not Worker CPU time.

| Task | Direct | Automatic | Local server | Cloudflare | Input bytes per remote call |
| --- | ---: | ---: | ---: | ---: | ---: |
| 100 invoices | 0.2 / 0.3 | 0.2 / 0.3 | 1.6 / 1.8 | 26.4 / 44.6 | 5,684 |
| 2,000 invoices | 2.1 / 2.5 | 1.6 / 2.8 | 7.1 / 9.8 | 47.5 / 125.9 | 119,484 |
| 10,000 invoices | 10.6 / 13.6 | 6.3 / 8.9 | 28.2 / 29.2 | 200.0 / 278.1 | 606,684 |
| 8 stops | 0.2 / 0.4 | 0.1 / 0.3 | 1.4 / 2.8 | 26.9 / 94.6 | 138 |
| 14 stops | 2.3 / 3.5 | 1.8 / 2.5 | 5.7 / 7.7 | 26.9 / 84.4 | 233 |
| 16 stops | 8.1 / 10.3 | 6.3 / 7.8 | 21.6 / 23.4 | 38.8 / 100.6 | 264 |

Automatic placement stayed local for all measured single requests on both machines. In that setting direct and automatic execute the same function. Differences can reflect browser optimization, cache warmth, timer resolution and system load. A speedup over forcing Cloudflare does not establish a planner advantage over running locally.

### Method and samples

- [Linux samples](eval/linux.json) use a Ryzen 5 7600 and headless Chromium build 1228. [Mac Studio samples](eval/studio.json) use M5 Max and headless Chromium build 1248. Linux used loopback only. Both were shared machines. The Mac had particularly variable background load. Measurements were collected separately, with no CPU pinning.
- With the [playground](README.md) running, `node web/measure.mjs target/results.json` exercises generated data. Two warm-up rounds precede 21 recorded rounds per case, rotating mode order. The two runs validated 4,914 measured calls plus warm-ups. The harness checks invoice pairs and amounts, checks route feasibility and distance, then compares every result with the direct reference. [Independent tests](examples/itinerary/tests/optimal.rs) check optimality on small inputs.
- The JSON samples preserve timings rounded to 0.0001 ms and the count and serialized bytes of remote inputs per trial. These exclude headers, responses and initial asset downloads. Each row reports the median and nearest-rank p95, the second slowest of just 21 trials. Tails are noisy.
- `direct` and `pool` are one and six manual browser workers. `device`, `home` and `cloudflare` pin a Truman client. `auto` shares that client's timing history, including pinned observations. `static` disables learning and queue adjustment. `parallel` uses a separate auto client with six workers. This is a warm mixed-use experiment, not isolated cold-start learning. It excludes client startup and module compilation.
- Both direct and Truman browser paths use one reusable instance per worker in this experiment. Multiple simultaneous pools with fresh per-call instances hit a Wasm allocation failure during stress testing. The opt-in reuse mode completed the run and a 1,200-call regression test. It retains guest memory and is appropriate only for reviewed stateless functions in one session. The SDK defaults to fresh instances and one worker. Browser memory, long-term stability and cold startup need separate measurement.

## Native versus Wasmtime on the server

The [host harness](scripts/measure-host.py) starts fresh release processes on Studio with both tasks registered. Each process handles a 16-stop route over authenticated loopback HTTP with keep-alive. It bypasses the customer gateway. Results use three processes per cell, each with three warm-ups and 21 recorded batches. RSS columns are medians of process readings in MiB. The timing columns pool the 63 measurements per cell.

| Host | Requests per batch | Median / p95 ms | Ready RSS | Peak RSS | End RSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| Linked Rust | 1 | 3.96 / 4.17 | 3.77 | 6.44 | 6.44 |
| Wasmtime | 1 | 5.58 / 5.67 | 20.09 | 22.58 | 20.16 |
| Linked Rust | 6 | 4.48 / 4.58 | 3.77 | 23.83 | 23.83 |
| Wasmtime | 6 | 6.31 / 6.42 | 20.12 | 34.88 | 20.38 |

The native server is faster for this task and has a smaller peak. Wasmtime released more resident memory after the burst. The native endpoint links trusted code and gives up the Wasm sandbox and fuel budget. These numbers cover the whole server process. They cannot establish RAM per customer, per isolate, or any advantage over workerd. [Process readings](eval/hosts.json) include startup times and a slow first native launch. The readiness probe uses a 2 ms sleep between attempts.

```sh
./truman build
cargo build --release --locked -p truman-host
cargo build --release --locked -p truman-host --example native
python3 scripts/measure-host.py
```

The script uses Unix process accounting on macOS or Linux. Six-request tests require at least six available host slots.

## Real ARM client and mobile bindings

A Raspberry Pi 5 ran the [native comparison](examples/compare/src/main.rs) using a release ARM64 musl binary. It rotated direct Rust, pinned local, pinned server and auto after three warm-ups, recording 21 samples per mode. For 16 stops, direct Rust took about 11.3 ms and auto about 13.3 ms. Auto stayed local at all sizes. We saw no reliable offload win on this hardware. Peak client process RSS was about 4 MiB.

| Pi destination | Median / p95 ms for 16 stops | Network path |
| --- | ---: | --- |
| [Studio Wasmtime](eval/pi-studio.txt) | 14.85 / 36.50 | SSH tunnel |
| [Linux Wasmtime](eval/pi-linux-wasmtime.txt) | 20.35 / 90.21 | SSH relays through Studio |
| [Linux linked Rust](eval/pi-linux-native.txt) | 12.99 / 60.74 | SSH relays through Studio |

These runs used ephemeral direct host credentials and bypassed the gateway. Tunnels add latency. To reproduce with an app gateway, the release `truman-compare` binary reads a short-lived grant from stdin and takes its origin as the first argument. The itinerary manifest must be present under `dist/`.

[Mobile results](mobile/README.md) include 22 passing checks from the first round and 33 in the pilot round including the Rust bridge. The iOS loopback test forced an offload using an explicit estimate. Android instrumentation exercised local computation and policy. The simulator timings varied heavily with host load. No physical phones, energy, sustained thermals or real user data were measured.

## Decision

Start with local execution and measure a simple worker pool first. Use the router when privacy rules, capacity or availability can change. The [synthetic replay](crates/router/README.md) shows both adaptation and a failure mode where an untried faster endpoint stays invisible. A convincing next test for automatic offload would compare it against a tuned pool and a fixed rule on physical phones under sustained load, including network delay, energy, cold start and memory. This release has no evidence for claiming that outcome yet.
