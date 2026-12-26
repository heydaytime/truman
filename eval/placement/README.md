# What actually needs another machine?

**Keep the existing planner. Measure queue freshness before building a predictor.**
We ran the resource planner from [main at df10d1e](https://github.com/heydaytime/truman/commit/df10d1ef30152f2fa3c9326338460c278a2a1424)
with profiles supplied by the benchmark. The experiment changes no runtime defaults.
See [the archive audit](SALVAGE.md) for the limits of the earlier evidence.

## Two runs of the same 368 requests

Every request had two real attempts, including known failures. The controller
checked each successful output against an independent JavaScript reference.
The counts below include repeated synthetic requests. They say nothing about
how often a particular project runs out of memory or needs a GPU.

| What worked | Requests | What the workers actually did |
| --- | ---: | --- |
| Only the PC | 96 | 32 touched 96 MiB, 32 executed a CUDA kernel, 32 queried a PC-only SQLite file |
| Only the Pi | 32 | Opened a Pi-only SQLite file |
| Neither | 32 | Both failed to allocate 320 MiB |
| Both | 576 | Either machine could finish, sometimes too late |

Truman routed all 128 one-sided cases correctly and refused all 32 impossible
ones. **All the eligibility-aware controls did too.** Blindly pinning to the
Pi failed 128 times, including 96 avoidable failures. Pinning to the PC failed
64 times, including 32 avoidable failures. Comparing elapsed totals for blind
pins would reward early errors.

### When both could run it

| Choice on the same 576 pairs | Seconds | Late out of 32 deadlines | Slower offloads | Slower local choices |
| --- | ---: | ---: | ---: | ---: |
| Local first | 30.945 | 32 | 0 | 226 |
| Remote first | 30.240 | 3 | 350 | 0 |
| Seeded random | 32.351 | 26 | 183 | 121 |
| Shorter advertised queue, local on ties | 22.467 | 3 | 2 | 100 |
| Current planner, including decision time | 17.162 | 3 | 9 | 9 |
| Faster measured outcome in hindsight | 16.863 | 3 | 0 | 0 |

The planner chose the faster endpoint on **558/576**. The 18 slower choices
cost 148 ms in total. The largest loss was 53.7 ms on a busy PC. No choice
could have met the three missed 35 ms deadlines in the recorded pairs. The
planner moved all 96 queued probes off the Pi and returned on the first job
after each queue cleared. It was given that queue signal.

Across **all 736 requests**, the planner finished 704, with 701 on time.
Its measured selections took 39.989 s including 185 ms for planning. The
two calibration passes added 1.886 s, bringing the total to **41.874 s**.
The queue rule took 45.259 s, local first 53.736 s, remote first 53.031 s,
random 55.142 s and hindsight 39.655 s. The planner saved **7.5%** against
the queue rule after calibration. Before calibration it beat that rule in
all 32 blocks. Both sessions used the same seed, workload order and hosts.

Planning p95 was 0.306 ms including metadata assembly, history lookup and
the Wasm call. Each session's first decision exceeded 10 ms (10.13, 10.32).
The remaining calls peaked at 1.28 ms. These are timings of the existing
planner on the Pi. Wasm loading, worker startup and test verification are
outside decision time. No neural network ran.

The planner's selected remote calls sent 7,212 bytes and received 108,220.
Calibration alone uploaded another **1,049,112 bytes**. This makes the probe
cost particularly important for short sessions. Remote first uploaded
22,384,448 bytes. Counts include application framing and base64, excluding
SSH and lower layers. There was no metered provider or billing data.

## What broke with stale queue information?

After seeing the first corrected baseline, we added **a separate stress test**.
It repeats the same small request 64 times. A seeded coin puts real CPU
work ahead of 40 local calls. The planner always sees an empty queue, even
when it is busy. Its timing history is still available. We kept this study
out of the baseline totals.

| Policy on these 64 pairs | Execution time alone |
| --- | ---: |
| Always local | 3,271 ms |
| Always remote | 953 ms |
| Truman with stale queue | 1,015 ms |
| Same planner replayed with the assigned queue delay | 652 ms |

With stale information Truman sent 62 jobs away and picked the faster
endpoint 40 times. Its own 24 ms of planning and 991 ms of calibration
bring this short session to 2.03 s. For the last row we changed just the
reported backlog and rebuilt selected-only history in order. This happened
to match hindsight. It is an optimistic replay. Measuring or transmitting
queue state has its own cost. A fresh reading does not predict a queue
change after dispatch.

**Next experiment.** Measure queue age and actual wait on representative
work, and compare that cost to the time lost to stale readings. Include
cold sessions and a cheap queue rule. Keep the reserved mix for a frozen
candidate. A result on this one pair of machines cannot justify training
a model, deploying calibration or setting a universal confidence threshold.

## Protocol and limits

- A Pi 5 ran the controller and a one-CPU worker. A Linux i5-10400 PC ran a
  four-CPU worker with CUDA. CPU affinity restricts usable logical CPUs.
  Other host activity was uncontrolled. The PC connection traversed two
  persistent SSH pipes via Studio. The Pi worker used a local pipe.
- Only the allocation subprocess has a hard address-space cap (64 vs 256
  MiB). Those are controlled limits, not the total RAM of either machine.
  The GPU worker squares 256 integers in a new CUDA context. This tests
  CUDA availability, not whether the arithmetic needs a GPU. Each database
  exists only in its worker's temporary directory.
- Work includes empty and 256 KiB checksums, a paced 12 Mbps upload, sequential
  and parallel Mandelbrot tiles, variable work at identical tile counts,
  background batches, a 35 ms interactive deadline and a queued CPU item
  with a 75 ms minimum. The link cap is sender pacing. The queue is
  controlled work on a serial worker. Deadlines are measured through
  completion so a late result remains visible. No timeout is counted as
  a fast success. Unexpected errors abort collection.
- Each session starts with 24 explicitly authorized synthetic probes. Three
  samples per host for each of four sizes estimate small-call cost, effective
  throughput and per-unit sequential and parallel time using medians.
  These are lab inputs to Truman. The shipped planner does not automatically
  send probes. Parallelism is internal to a worker, one invocation per plan.
- The controller uses the actual Rust Wasm planner and Box history store.
  It plans before either attempt, varies endpoint order by seed and feeds
  back only a selected success within deadline, subtracting advertised queue
  and estimated upload as in the Box SDK. An initial harness trial wrongly
  substituted worker compute time and was discarded before both reported
  sessions. CI reconstructs decisions from the saved pairs.
- Timings run from request framing through the parsed reply. The test
  excludes setup, input generation, independent reference checks and writing
  the trace. Baselines replay measured pairs with no selection cost. Totals
  sum selected calls, never both attempts. Dispatch order, worker warmth
  and future contention could differ under independent live policies.
  The hindsight minimum benefits from noise. The results are descriptive
  and the workload frequencies are chosen by the experiment.

## Reproduction

These commands run from the repo root on Node 24.2+ with TypeScript stripping enabled.

```sh
cargo build --locked --release --target wasm32-unknown-unknown -p truman-router
export PLACEMENT_WASM=target/wasm32-unknown-unknown/release/truman_router.wasm
node --test eval/placement/placement.test.mjs
node eval/placement/score.mjs eval/placement/{first,repeat}.json.gz
node eval/placement/score.mjs eval/placement/stale.json.gz
```

For a live collection, use isolated directories on two Linux machines
with Python 3.12+, the first without CUDA and the second with a working
NVIDIA driver supporting PTX 7.0 and sm_75. Put the Wasm file at
`router.wasm` and preserve the paths to `eval/placement`, `web/abi.mjs` and
`boxes/src/history.ts` on the client. The peer needs only the worker.
The recorded Pi had distro Node 22.22.1 without TypeScript support, so
the workspace esbuild bundled run.mjs with its imports as ESM for Node
before copying it beside worker.py. The SDK runtime requirement is unchanged.

```sh
python3 eval/placement/relay.py \
  ssh -T CLIENT 'cd LAB && node eval/placement/run.mjs router.wasm first.json.gz baseline' -- \
  ssh -T PEER 'cd LAB && MALLOC_ARENA_MAX=1 python3 worker.py home'
```

Use separate output paths for new sessions. The controller refuses to
overwrite files. The two baseline traces and stale trace are compressed
JSON with worker profiles, Wasm digest, probe timings, per-call choices,
order, verified outcomes and timing breakdowns. The reserved split uses
a different seed, batch sizes, upload sizes, bandwidth and a combined
condition. It has no measured outcomes yet. Do not tune on it.
