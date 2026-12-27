# Truman stack measurements

Ship reviewed tasks with an ordinary Worker as JavaScript or compiled Rust/Wasm. Use a separate sandbox for programs supplied at runtime. QuickJS supports interpreter limits inside a regular Worker. A fresh V8 Dynamic Worker gives each program fresh globals and incurs a creation for each execution. A script's estimated duration alone cannot decide which isolation model is appropriate.

The useful property is that an app can keep its files on one device, send only the arguments of an approved operation elsewhere, and make that decision per call. The results show several large improvements on specific operations. They give no basis for claiming a universal 10× speedup over Cloudflare, native code or a tuned fixed engine.

## What the comparisons measure

All times are milliseconds. Tables show medians unless specified. Percentiles use the nearest rank. Inputs were synthetic and each harness verifies results. The Linux host was an Intel Core i5-10400, 6 cores, 12 logical CPUs, Node 24.24.0, Chromium 160.0.8195.19, workerd 1.20261217.1 and Miniflare 5.20261217.1. The GPU was an NVIDIA GeForce RTX 3060 Ti. The Pi was a physical four-core ARM64 Cortex-A76 machine. The Mac was under other load. We used the same signed task package for comparisons between devices. No customer work was transferred.

The comparisons distinguish a process start, a fresh guest on a warm host, a durable file commit and a complete network request. These have different boundaries. Hosted results include an explicit description of the caller. Local workerd measurements include Miniflare overhead. They cannot establish Cloudflare's infrastructure cost or memory density.

## A real operation first

The [agent trace scanner](examples/triage/src/lib.rs) adds run, failure, token and failed-token counts from JSONL records. The [test](boxes/bench/traces.mjs) generates fresh records with several providers' usage field conventions and knows the answer before serialization. It uses the signed Rust/Wasm task and an equivalent JavaScript implementation. Each entry is the median of 301 invocations after five warmups. All ten paths use the same input per round, with rotated order. Only the direct calls bypass planning. Compare engines within each host.

| Records on Node | JS direct | JS via Task | Rust/Wasm in thread | Rust/Wasm worker | QuickJS worker |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 0.013 | 0.311 | 0.422 | 0.596 | 3.630 |
| 10 | 0.041 | 0.347 | 0.475 | 0.648 | 4.388 |
| 100 | 0.202 | 0.601 | 0.862 | 1.055 | 11.209 |

| Records on local workerd | JS direct | JS via Task | Rust/Wasm in thread | QuickJS | Fresh V8 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 2.647 | 2.697 | 3.036 | 6.397 | 14.548 |
| 10 | 2.737 | 2.776 | 3.004 | 7.154 | 14.522 |
| 100 | 2.973 | 3.231 | 3.718 | 16.300 | 14.296 |

Trusted JavaScript in the application's own realm was fastest. This is a reason to call a known function directly if the app needs only one trusted implementation in one location. Registering it as a Task adds input validation and marshalling, policy, placement, reservations and a receipt. These are end-to-end timings in a mixed suite. The difference between columns cannot be attributed to the planner alone.

Among the fresh guests, Node's Rust/Wasm worker was 10.6× faster than the metered script at 100 records. On workerd the Rust/Wasm task was 4.4× faster than QuickJS. V8 became competitive with QuickJS as parsing work grew. The two in-thread paths cannot preempt a blocked host thread. The worker path can be terminated. In a separate 201-round run without trusted controls, the corresponding comparisons were 10.1× and 4.1×. [Expanded results](eval/stack/traces.json) · [Guest-only run](eval/stack/traces-isolated.json)

For a second fixed task, the Rust embedder measured native invoice matching and the Wasmtime version, both including the JSON boundary. At 10, 1,000 and 10,000 rows native took 0.009, 0.687 and 7.235 ms. Wasmtime took 0.056, 1.799 and 19.700 ms. First-time compilation and validation cost 198 ms on this run. Trusted linked Rust was the fastest here. The Wasm boundary costs time and gives the host memory and fuel limits. [Embedded results](eval/stack/precompiled.json)

## Changing programs

A [shared set of five programs](boxes/bench/workloads.json) ran 301 times per host and workload. The suite rotates host and workload order. Node and Chromium include the handoff to a worker thread. The Rust adapter uses Wasmtime. Each workerd column uses the same parent Worker with an external timer through the response body.

| Program | Rust host QuickJS | Node QuickJS | Chromium QuickJS | workerd QuickJS | workerd fresh V8 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Print 42 | 0.671 | 2.125 | 1.800 | 3.697 | 8.805 |
| Group 256 JSON rows | 1.385 | 2.824 | 2.500 | 4.386 | 9.094 |
| 100,000 integer steps | 27.538 | 24.426 | 24.800 | 31.058 | 9.480 |
| One host tool call | 0.761 | 2.521 | 2.100 | 3.815 | 9.339 |
| Write and read 16 KiB | 0.968 | 2.581 | 2.200 | 4.195 | 9.411 |

A no-op workerd request took 1.998 ms. Grouping five tiny evaluations in one request gave 2.176 ms per QuickJS evaluation and 7.224 ms per fresh V8 evaluation. Neither comparison subtracts a baseline. The first tiny calls after host setup were 34.0 and 10.9 ms respectively, a single observation each. The V8 case creates a Dynamic Worker every time. Reusing mutable V8 globals would change the isolation contract. These results do not rank permanently loaded V8 functions against QuickJS. [Engine samples and methodology](eval/stack/engines.json)

### Can the planner pick the right engine?

The following timings describe a historical latency-only policy. The current Box planner excludes Dynamic Workers from automatic selection and requires an explicit implementation pin.

We [calibrated](boxes/bench/selection.mjs) one work measure using 11 trials at 256 and 100,000 steps of an integer recurrence per implementation. Then we used different seeds and seven other lengths. The local workerd planner selected the faster pinned median at all seven sizes, choosing QuickJS through 16,384 steps and V8 from 32,768. Each mode ran 101 times at each size. The evaluation sets did not train the model.

| Equal mix of seven sizes | Mean | Median | p95 |
| --- | ---: | ---: | ---: |
| QuickJS | 41.183 | 9.350 | 197.868 |
| V8 | 7.595 | 7.392 | 8.806 |
| Automatic | 6.365 | 7.255 | 8.705 |

Automatic reduced mean latency by 16.2% relative to the better fixed engine in this mix. Its median advantage was 1.9%. At one million steps automatic took 8.631 ms and fixed QuickJS took 197.202 ms. The 22.8× ratio describes that one loop. An unrelated program has no reliable step count unless the app supplies one. [Selection results](eval/stack/selection.json)

### Ordinary Workers and dynamic loading on local workerd

Across [run one](eval/stack/local-workers-1.json) and [run two](eval/stack/local-workers-2.json), bundled JavaScript or bundled Rust/Wasm had the lowest median of the execution paths in all six cases. The small cases are near the overhead of the control. Absolute times shifted under load. These are local batch latencies with no Cloudflare requests.

The [driver](boxes/bench/edge.mjs) rotates eight modes for 24 measured rounds after two warmups in each process on an Apple M5 Max. It sends one local RPC per serial batch and validates each item against an independent result outside the timer. Each pair below shows the two runs' **median milliseconds per batch**. The JSON also includes samples, p95 and first use of each program on an initialized host. First use is a single observation and includes setup effects.

| Input | Items | Control | Bundled JS | Rust/Wasm | Stable ID | Fresh direct | QuickJS | Fresh sandbox | Auto |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| tiny | 16 | 1.00 / 1.65 | 0.83 / 1.45 | 1.15 / 1.90 | 1.29 / 1.91 | 34.42 / 46.32 | 10.61 / 15.75 | 46.36 / 59.35 | 11.83 / 15.11 |
| sum | 16 | 1.04 / 1.75 | 0.96 / 1.40 | 1.20 / 1.94 | 1.33 / 2.51 | 34.21 / 43.70 | 13.03 / 16.42 | 45.51 / 55.92 | 12.68 / 17.36 |
| 16384 | 16 | 1.29 / 1.85 | 1.15 / 1.89 | 1.71 / 2.88 | 3.66 / 4.46 | 42.08 / 52.99 | 41.71 / 48.53 | 51.06 / 63.60 | 41.92 / 45.99 |
| 32768 | 16 | 1.27 / 1.90 | 1.54 / 2.30 | 1.63 / 2.13 | 4.79 / 6.00 | 41.11 / 55.50 | 67.73 / 78.93 | 52.12 / 68.53 | 67.34 / 78.25 |
| 100000 | 8 | 1.28 / 1.91 | 1.73 / 2.42 | 1.57 / 2.36 | 6.03 / 7.41 | 25.24 / 32.14 | 88.31 / 97.72 | 31.13 / 40.06 | 29.99 / 38.49 |
| 1000000 | 2 | 1.38 / 1.82 | 2.98 / 3.95 | 1.70 / 2.49 | 12.03 / 12.90 | 9.97 / 12.24 | 201.99 / 222.26 | 11.17 / 13.42 | 11.66 / 13.13 |

- **Trusted code.** The [probe](boxes/bench/edge-worker.mjs) calls a bundled function or instantiates a compiled [Rust module](boxes/bench/kernel.rs) for each input. The module uses direct exports and linear memory. Both omit the deployed catalog's HTTP, authentication and general JSON interface. The control constructs inputs and returns placeholders. No control time is subtracted.
- **Loader comparison.** Stable and fresh direct run identical pure JS modules, inputs, limits and diagnostic fields through `.get()` and `.load()`. Only the loader strategy changes. The three versioned IDs represent the constant, sum and loop. Loop lengths are inputs. Reuse was faster in all 240 paired rounds across the first five rows, but only 9 of 48 at one million steps. Avoid generalizing this synthetic loop into a routing threshold.
- **Untrusted code.** QuickJS and fresh sandbox use the full Truman script interface with JSON input, files and captured output. Auto in these recorded runs used the latency-only profile. The current benchmark requires zero automatic Dynamic Worker creations. That profile cannot choose a bundled function or stable loader. The trusted functions lack the same sandbox guarantees. Sharing globals across arbitrary scripts could leak data even if their source is identical.

Each run executed 1,927 items per mode including first use and warmups. The stable loader observed three isolate starts and fresh direct observed 1,927. A cached isolate may be evicted. [Cloudflare counts](https://developers.cloudflare.com/dynamic-workers/pricing/) the same stable ID and code once per day and each fresh load separately. The [offline model](boxes/bench/worker-usage.mjs) estimates **creation fees only**, assuming one day per report and exhausted free quota. Stable would incur $0.006, fresh direct and fresh sandbox $3.854 each, and the historical auto policy $0.52 for 260 V8 selections. Bundled JS, Wasm and QuickJS incur no Dynamic Worker creation fee. Request charges, CPU and storage are excluded. These estimates are independent of isolate restarts and are never used as spending authorization.

### Hosted Cloudflare (historical)

The [private Worker](boxes/cloudflare/worker.mjs) was deployed without a public URL or a fetch handler. We timed calls from outside because a [Workers clock](https://developers.cloudflare.com/workers/runtime-apis/performance/) can stand still during CPU work. Wrangler established a remote binding. The client reused one RPC connection per experiment. All displayed times include network and proxy delay. None measure billed CPU. We excluded earlier per-call connections because they timed connection setup and produced errors at shutdown. The persistent runs closed cleanly.

One request at a time, with 101 calls per size and mode, three warmups, five sizes and a durable write, rollback, cross-engine read and deletion check. The original local workerd profile had mean times of 54.76 and 34.69 ms across two runs versus 66.50 and 37.95 for fixed V8. The p95 for fixed V8 changed from 229.04 to 91.61 ms. The median gap between the engines at 32,768 steps was less than 0.4 ms in each session. [Run 1](eval/stack/hosted.json) · [Run 2](eval/stack/hosted-repeat.json)

To reduce the effect of the network we made one RPC to an ephemeral private caller that issued a batch of serial calls in Cloudflare. Each result was verified independently. Control constructed the inputs and returned placeholders without invoking the service. The driver rotated cases and modes for 51 rounds after two warmups. We deleted the caller after the run. These are **total batch medians**, with no time subtracted.

| Program | Calls per batch | Control | QuickJS | Fresh V8 | Faster pinned engine by round |
| --- | ---: | ---: | ---: | ---: | --- |
| Print 42 | 16 | 12.93 | 79.23 | 256.28 | QuickJS 50 / 51 |
| Sum 256 numbers | 16 | 12.92 | 91.62 | 268.63 | QuickJS 50 / 51 |
| 16,384 steps | 16 | 12.83 | 165.07 | 292.03 | QuickJS 44 / 51 |
| 32,768 steps | 16 | 12.77 | 248.12 | 319.73 | QuickJS 37 / 51 |
| 100,000 steps | 8 | 12.86 | 283.52 | 219.18 | V8 48 / 51 |
| 1,000,000 steps | 2 | 13.23 | 572.71 | 87.62 | V8 51 / 51 |

#### Scope of the historical calibration

The local profile switched to V8 near 19,100 steps. It switched too soon in the hosted batch. We [fit each engine](boxes/bench/calibrate.mjs) by ordinary least squares on the four numeric loop lengths in the [batch report](eval/stack/edge.json). For this fit only, subtract the median control from each engine's median and divide by the item count. The fitted costs are 5.70 + 0.000274 × steps for QuickJS and 19.81 + 0.0000177 × steps for V8. Those estimates cross near 55,000. The model describes this workload on this service. Neither source length nor payload bytes are a general instruction count.

A [separate test](eval/stack/hosted-holdout.json) used new seeds and seven lengths outside that calibration set. There were 101 rounds per length with both pins and the existing automatic route. On those paired calls, the hosted estimate matched the engine that won more rounds at 7 of 7 lengths. It matched the lower pinned median at 6 of 7. At 24,576 steps QuickJS won 61 rounds while V8's overall median was 0.31 ms lower. At 49,152 steps the medians were within 0.05 ms. We chose the hosted estimate for the deployed private Worker. Explicit pins and metering requirements take precedence.

After deploying that profile we [repeated the test](eval/stack/hosted-calibrated.json) with both fixed engines interleaved. Every result and all 707 automatic decisions matched the expected values. These are 2,121 timed requests. Each invocation used a fresh guest. The timed set excludes setup, three warmups per length and mode, and the durable workspace test.

| Hosted profile, equal mix | Mean | Median | p95 | p99 |
| --- | ---: | ---: | ---: | ---: |
| QuickJS | 50.012 | 32.302 | 133.703 | 194.689 |
| Fresh V8 | 43.756 | 34.424 | 100.359 | 183.766 |
| Automatic | 40.590 | 33.368 | 93.559 | 112.504 |

The automatic mean was 7.2% lower than fixed V8. QuickJS had the best aggregate median. This time the planner picked the lower median in six of seven groups and the winner by paired rounds in five. At 81,920 steps it picked V8 even though QuickJS's median was 0.40 ms lower. The near ties moved as load changed. The automatic mean in the earlier session was 41.001 ms versus 40.828 for V8. These sessions establish a useful crossover, with insufficient evidence for a precise percentage gain from changing the profile itself.

## Memory and startup

### Rust process

We compared the [first stack build](https://github.com/heydaytime/truman/commit/1f6bb434afa653d15bd419ad3a589169f3dd93f1) with the precompiled interpreter. The latter checks the pinned Wasm and builds a target-compatible native image during Cargo compilation. The binary loads only its own linked image. This trades a larger executable for quicker startup. Live default sandboxes share the prepared interpreter. The interrupt clock parks when idle.

| Linux executable | Median elapsed | p95 | Median peak RSS | Binary |
| --- | ---: | ---: | ---: | ---: |
| Compile interpreter on startup | 1,243.61 | 1,252.82 | 50.59 MiB | 17.11 MiB |
| Precompile at build time | 7.58 | 7.89 | 16.98 MiB | 18.95 MiB |

Each trial launched a fresh process, opened in-memory SQLite, ran a write and read, checked a receipt and exited. There were 31 trials per build in alternating order. GNU time and process launch are included. Filesystem caches were left warm. This is a 164× improvement over our own earlier cold path. On a retained Rust handle, a durable read, increment and commit took 2.03 ms with a 2.27 ms p95. [Startup samples](eval/stack/startup.json) · [Earlier embedder](eval/stack/embedded.json) · [Current embedder](eval/stack/precompiled.json)

### Logical boxes and live guests

With one warm Node worker, 1,000 empty in-memory boxes added 4.87 MiB of process RSS above a 109.37 MiB baseline. After one sequential run per box the process used 136.27 MiB. Destroying all boxes freed JavaScript heap but did not immediately return all RSS to the OS. Empty boxes are file and session objects. The same process did not have 1,000 programs running concurrently. [Storage samples](eval/stack/storage.json)

To measure simultaneous execution, a [separate experiment](boxes/bench/residency.mjs) started a new local workerd process per trial, primed its engine, and held every guest at a barrier on a tool call. Each guest retained a unique marker and a 4 KiB buffer across the barrier. We read the process's proportional set size from Linux `smaps_rollup` before and during the pause. Seven independent processes contributed to each cell. Growth is the median of within-process differences.

| Live guests | QuickJS growth | V8 growth | Total QuickJS | Total V8 |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 2.08 MiB | 1.01 MiB | 125.30 MiB | 99.53 MiB |
| 4 | 7.91 MiB | 7.21 MiB | 131.13 MiB | 105.71 MiB |
| 8 | 15.25 MiB | 15.87 MiB | 138.46 MiB | 114.62 MiB |
| 16 | 25.71 MiB | 33.21 MiB | 149.25 MiB | 131.95 MiB |

V8 used less total process memory at all tested counts. QuickJS began with a larger prepared image and added less at 16 guests. The parent Worker, runtime and allocator are included. This does not establish a crossover above 16 guests. [Residency observations](eval/stack/residency.json)

### Files and bursts

Node read, increment and commit, 201 samples per file size. Each cell gives median / p95 in ms. SQLite used a disk-backed filesystem. Loopback includes client serialization, authentication, opening the workspace and the response.

| Backend | 64 bytes | 128 KiB |
| --- | ---: | ---: |
| Memory | 1.87 / 4.93 | 5.36 / 9.88 |
| SQLite | 5.08 / 9.85 | 15.60 / 20.75 |
| Private server | 8.67 / 15.83 | 22.43 / 28.26 |

In bursts of 16 independent in-memory boxes, one Node worker completed 662 jobs/s with request p95 of 23.59 ms. Four workers completed 1,509 jobs/s with p95 of 10.93 ms. Each configuration ran 3,216 jobs. The implementation copies the live tree for each program. Large workspaces increase both memory and commit cost. [Storage methodology](boxes/bench/storage.mjs)

## Device or backend

The [placement sweep](boxes/bench/placement.mjs) uses exact route planning. It calibrates each destination with 11 samples at 6 and 16 stops, varies the input for evaluation, rotates modes and sizes, verifies the route length and compares all results. Only automatic runs feed the automatic history. The harness explicitly calls remote pins with synthetic inputs. A normal session never probes them.

| Host and stops | Device | Same-host Wasmtime | Cloudflare over HTTPS | Automatic |
| --- | ---: | ---: | ---: | ---: |
| Linux, 8 | 0.59 | 1.14 | — | 0.66 |
| Linux, 16 | 16.48 | 24.60 | — | 17.86 |
| Mac, 8 | 0.51 | 1.10 | 19.97 | 0.55 |
| Mac, 16 | 6.47 | 7.97 | 34.15 | 6.63 |

There were 201 rounds per size on [Linux](eval/stack/placement-linux.json) and 101 on the [Mac](eval/stack/placement-studio.json). The Mac chose the device for all 606 automatic calls. Direct HTTPS used the deployed authenticated catalog, distinct from the script service. This is a reason to avoid routine offload on a fast machine. The planner itself costs time, especially for sub-millisecond work.

On the Pi, the remote was a separate physical Mac reached through an authenticated loopback SSH relay. The CPU and network were not reserved. We ran five independent sessions of 101 rounds per size. Each latency column below is the median of the five session statistics. Counts are totals. [Session 1](eval/stack/placement-pi.json) · [2](eval/stack/placement-pi-2.json) · [3](eval/stack/placement-pi-3.json) · [4](eval/stack/placement-pi-4.json) · [5](eval/stack/placement-pi-5.json)

| Stops | Device | Remote | Automatic | Remote p95 | Automatic p95 | Automatic offloads |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 8 | 0.77 | 5.68 | 0.80 | 13.66 | 1.44 | 0 / 505 |
| 11 | 1.07 | 5.70 | 1.19 | 12.92 | 2.21 | 0 / 505 |
| 13 | 2.62 | 6.18 | 2.87 | 26.09 | 3.62 | 0 / 505 |
| 14 | 5.47 | 7.35 | 5.25 | 23.20 | 6.96 | 0 / 505 |
| 15 | 10.00 | 8.65 | 11.05 | 18.49 | 12.86 | 109 / 505 |
| 16 | 21.89 | 14.19 | 21.73 | 76.41 | 23.93 | 168 / 505 |

The router missed the faster median for some large jobs. At 15 stops it was slower than either pin. A few slow remote calls can keep the program on the device after the network recovers. At 16 stops automatic had a better tail than remote. The current algorithm estimates recent typical latency. It does not explicitly optimize p95. Applications can refresh capacity, reset history after a network change or pin a destination. The results do not justify automatic placement for every workload.

### Parallel work

The [Pi batch sweep](eval/stack/parallel-pi.json) measured 41 trials per size with four local threads and eight server slots, both warmed up. Both pins could use all eligible lanes. The router picked a single destination for each ordered batch. The local application and server used the same signed module as the single-job tests. The network link and the loaded Mac were shared with other activity.

| Independent jobs | Stops each | Device | Remote | Automatic | Automatic p95 | Remote selections |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 4 | 8 | 1.31 | 8.03 | 1.38 | 6.34 | 0 / 41 |
| 16 | 8 | 4.67 | 20.41 | 4.71 | 11.82 | 0 / 41 |
| 4 | 16 | 25.74 | 16.36 | 26.53 | 87.64 | 17 / 41 |
| 16 | 16 | 102.39 | 44.31 | 42.21 | 108.99 | 41 / 41 |

In the largest batch, automatic used the server in every trial and the median was 2.43× faster than the device. Most calls used eight lanes. The small difference between automatic and pinned remote is within the observed variation. The four-job, 16-stop case illustrates the downside of estimating batch throughput from single calls. It had a worse tail than either pin.

### Second backend

We tested the extracted x86-64 Linux release on a separate Ryzen 5 7600 server, with the same Pi client. The server verified the signature and checksums and ran a separate Rust Box smoke test. Both sides used loopback sockets. The traffic went through two SSH forwards via the Mac. This adds an extra hop. The production machine and link remained in use, and the test ran at low CPU priority.

For a single 16-stop request, median device times were 21.87–21.92 ms. The remote medians ranged from 23.75 to 25.99 ms. The router kept 270 of 303 of these on the Pi. Automatic medians were 21.77–21.88 ms. [Single runs 1](eval/stack/route-server1-0.json) · [2](eval/stack/route-server1-2.json) · [3](eval/stack/route-server1-4.json)

| Sixteen 16-stop jobs | Device | Remote | Automatic | Device p95 | Automatic p95 | Offloads |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [First session](eval/stack/route-server1-1.json) | 101.88 | 79.35 | 91.59 | 114.38 | 147.55 | 33 / 41 |
| [Second session](eval/stack/route-server1-3.json) | 101.38 | 58.28 | 70.33 | 112.21 | 134.92 | 41 / 41 |

The server was useful for throughput. The device offered a more predictable tail. An application with strict interactive latency requirements should test both before enabling remote execution. The same 16-job batch at eight stops remained on the device in all 82 trials.

## CPU or GPU

The [vector search example](demos/vector/README.md) scores signed 64-dimensional byte vectors and returns the exact top five per query. It checks the row IDs, scores, ordering and ties against CPU results. The first implementation transferred every score to the CPU. At the largest size, it took 194.48 ms including setup against 38.45 ms on CPU. The revised implementation keeps the corpus on the device and reduces each lane's output to k candidates before transfer.

| Corpus rows × queries | First CPU | First GPU | Resident CPU | Resident GPU | Final choice |
| --- | ---: | ---: | ---: | ---: | --- |
| 1,024 × 1 | 0.021 | 79.77 | 0.023 | 0.052 | CPU |
| 16,384 × 8 | 0.854 | 78.99 | 0.426 | 0.373 | GPU |
| 131,072 × 32 | 9.668 | 82.08 | 9.371 | 2.991 | GPU |
| 262,144 × 64 | 38.494 | 90.17 | 38.058 | 10.322 | GPU |

Each cold pair used a fresh process, GPU first, 31 times. These times include GPU setup, transfers and ranking, excluding process launch, input generation and device discovery. Driver compiler caches may persist. Resident trials used the same corpus and query shape, alternated order, warmed both paths four times and measured 201 times per shape. The automatic plan was checked after timing, with both paths trained. The GPU lost every cold comparison. Reusing the index gave a 3.69× advantage on the largest batch over this CPU implementation. A tuned SIMD library or another device could give different results. [Original](eval/stack/vector-original.json) · [Optimized](eval/stack/vector.json)

## Mobile clients

We built the Apple XCFramework and Android AAR from the same signed task package. The client SDKs link known Rust tasks. These figures cover the existing task API. They say nothing about running arbitrary guest programs on a phone.

| Operation | Swift on macOS | iOS 27.2 simulator | Android 17 emulator |
| --- | ---: | ---: | ---: |
| 2,000 invoices, typed objects | 3.952 | 2.895 | 353.417 |
| 2,000 invoices, prepared JSON | 2.077 | 1.732 | 90.167 |
| 16-point local route | 4.502 | 3.218 | 4.283 |

[Medians of 11 calls](eval/stack/mobile.json) after one warmup. The [Swift](mobile/apple/Tests/TrumanTests/TrumanTests.swift) and [Kotlin](mobile/android/src/androidTest/kotlin/dev/truman/sdk/TrumanBatchTest.kt) tests used release Rust and debug test runners. JSON excludes input creation and verifies the total in the output string. Typed calls also construct the returned records. The Kotlin bulk path warrants profiling on physical hardware. Host load varied substantially, including during the Android run. These numbers cannot predict handset latency or battery use. See the [earlier simulator runs](mobile/README.md#evaluation-on-mac-studio) for variation.

Seven Swift tests and seven JVM tests passed on macOS. Eight XCTest cases passed on the simulator, including calls to a private Wasmtime host. Eight Android instrumentation tests passed on the emulator offline.

## End-to-end checks

A fresh Linux checkout assembled from the Git tree passed 85 distinct Rust tests, 85 Box SDK tests, 22 web tests, one SQLite interoperability test and one browser playground test. The total of 194 counts the four vector CPU tests only once. It includes the optional Redis restart and physical GPU tests, which run separately from the default suite. The platform tests above and timed trials are additional.

- The [browser test](boxes/test/private-trace.test.mjs) uses two offline Wasm workers to scan 400 synthetic events containing prompts. A fresh agent program calls a host tool. With local computation unavailable and the browser offline it fails without requesting a credential. After reconnecting, an attempt to submit raw text fails. The one accepted offload is exactly 47 bytes of JSON containing four pairs of counts. Both paths locate the change after record 200. The test passed against local workerd and against the authenticated hosted catalog. The test backend supplies an application credential to the browser and holds the upstream secret. The measured bytes exclude headers, grants and responses. The application must authorize the counts themselves for disclosure.
- The [signed release check](scripts/check-bundle.mjs) extracted each host archive, verified its hashes and signed catalog and ran 10,000 scoped calls at concurrency four. The [Linux archive](eval/stack/gateway.json) gave 0.799 ms median and 1.305 ms p95. The [loaded Mac](eval/stack/gateway-mac.json) gave 0.375 ms and 1.053 ms. Both rejected the wrong task with 401, reported 503 readiness after upstream shutdown and returned 502 on a subsequent call. A [Linux repeat](eval/stack/gateway-linux-repeat.json) gave 0.790 ms and 1.257 ms. A [Mac repeat](eval/stack/gateway-mac-repeat.json) during the emulator tests gave 0.882 ms and 10.556 ms. These are loopback gateway measurements with a small input.
- Each SDK archive was installed offline and type-checked from a clean downstream project. A script in Node wrote a SQLite file, and a separate Rust process read it. Browser checks started a new worker for every job offline, recovered the last committed revision after failure and rejected a corrupted worker script. The full suite also covered metering, tool grants, cancellation, concurrent commits, invalid archives, restart and shared Redis quotas. The GPU tests used physical hardware.
- These checks qualify a controlled application pilot. The test credential and synthetic origin do not replace the adopting application's identity, authorization, retention or capacity tests. Neither this suite nor the memory experiment certifies an adversarial multi-tenant execution service. No customer device accepts another customer's workload.

## Reproducing the measurements

The local suite uses the [pinned Rust toolchain](rust-toolchain.toml), the Wasm target, Node 24, Playwright Chromium, Python 3 and the two npm lockfiles. [CI](.github/workflows/test.yml) runs the correctness suite without deploying or using cloud credentials. The timing harnesses are separate because they rely on machine load and some require dedicated resources.

The following builds a fresh test catalog and signs it with an ephemeral key. Use a disposable checkout. `./truman test` replaces the catalog in `dist`. When measuring an existing signed release, keep its files, pin its own public key and skip rebuilding and signing. Use the same signed artifacts for every host in one comparison.

```sh
npm ci --prefix web
npm ci --prefix boxes --ignore-scripts
web/node_modules/.bin/playwright install chromium --only-shell
node boxes/vendor/quickjs/verify.mjs
./truman test
cargo build --locked --release -p truman-cli -p truman-host -p truman-box
pin=$(openssl rand -base64 32 | target/release/truman sign)
export TRUMAN_RELEASE_PUBLIC_KEY="$pin"
target/release/truman verify --signed
npm run build --prefix boxes

BENCH_N=301 node boxes/bench/engines.mjs
BENCH_N=101 node boxes/bench/selection.mjs
BENCH_N=301 node boxes/bench/traces.mjs
BENCH_N=201 node boxes/bench/placement.mjs
BENCH_N=41 node boxes/bench/placement.mjs --batch
TMPDIR="$PWD/target" BENCH_N=201 node --expose-gc boxes/bench/storage.mjs
BENCH_N=301 cargo run --locked --release -p truman-box --example measure
```

- Linux memory measurements use `BENCH_N=7 node boxes/bench/residency.mjs`. Fresh-process startup uses `python3 scripts/measure-startup.py --samples 31` with GNU time. For the paired test add `--baseline` with the path to the earlier release build of `truman-box` from commit `1f6bb43`.
- The [OpenCL demo](demos/vector/README.md) needs an OpenCL GPU and its driver. Use `cargo build --locked --release --manifest-path demos/vector/Cargo.toml` and `python3 scripts/measure-vector.py --samples 31 --resident 201`.
- A two-device placement test uses an authenticated eight-slot host on loopback, an SSH forward and `TRUMAN_BENCH_RELAY` and `TRUMAN_BENCH_KEY` on the client. The relay value must be a loopback HTTP origin. The Pi used Node 24 on ARM64. Single-job runs used 101 rounds.
- Run `BENCH_N=1 node boxes/bench/local-service.mjs` for a local smoke check or add `--holdout` for the independent sizes. Run `BENCH_N=24 node boxes/bench/edge.mjs` twice in separate processes for the comparison above, saving each report before the next run. The benchmark needs rustc on PATH with the wasm32-unknown-unknown target. Use one measured round for a smoke check. Both use Miniflare and workerd on loopback. They write `target/local-service.json`, `target/local-service-holdout.json` or `target/local-batch.json`.
- Hosted measurements above are historical. Local timings exclude the hosted network and service binding. Use `node boxes/bench/calibrate.mjs eval/stack/edge.json` to reproduce the shipped coefficients offline from the recorded data.
