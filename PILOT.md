# Truman · pilot brief

An agent app should be able to inspect a customer's private history without uploading it. Truman lets the developer write a Rust function once, keep sensitive work on the device and permit a server to handle selected steps. The app controls each permission. A customer's device never executes another customer's jobs.

## Trace benchmark

The synthetic support agent completed 4,800 runs. The failure rate rose from 2.0% to 20.8% after run 3,000. This measures detection of a change in failure rate. It cannot establish the cause. No customer traffic or revenue is represented.

The example starts with 1,613,370 bytes of generated JSONL. The optional remote task body is 415 bytes, a 99.974% reduction relative to the raw trace. Headers, responses and app downloads are excluded. The saving comes from a developer-defined projection that discards everything except counts. A hand-built pipeline can make the same reduction. Truman supplies the local execution boundary, routing, task versioning and transport.

[Recorded samples](eval/trace.json) were collected in headless Chromium on a shared Mac with an M5 Max. The benchmark read an in-memory blob, ran 48 blocks of 100 records and checked every count, the 250,442 tokens in failed runs and the split location. Each path had three warm-ups followed by 21 rotating trials with warm clients. Timing excludes app startup, sample generation and chart rendering.

| Path | Median | p95 | Task input sent |
| --- | ---: | ---: | ---: |
| Handwritten JavaScript on the foreground thread | 2.3 ms | 2.6 ms | 0 B |
| One local Truman worker | 14.0 ms | 15.7 ms | 0 B |
| Four local Truman workers with fixed placement | 7.2 ms | 9.4 ms | 0 B |
| One local Truman worker and Cloudflare analysis | 41.0 ms | 97.5 ms | 415 B |

The direct baseline knows the fixture schema. It has no policy checks, worker transfers or sandbox. The four-worker trial also disables timing history for the pinned scan. The remote analysis is intentionally small to make data disclosure easy to inspect. It is slower here. [Earlier comparisons](MEASUREMENTS.md) also found that a tuned local worker pool beat automatic offload on the route task.

## Other verification

- The Apple and Android bindings expose device-only trace analysis. Tests passed on macOS, JVM, an iOS simulator and Android emulator. The [mobile report](mobile/README.md) identifies the devices and test limits.
- The [artifact test](scripts/check-bundle.mjs) ran extracted release services on Apple silicon and x86-64 Linux. Each platform completed 10,000 loopback requests at concurrency four with one short-lived customer grant and per-process quotas. Every result matched. A grant for a different task returned 401. After host shutdown readiness returned 503 and a new authorized call returned 502. This exercised a tiny four-window summary. It is neither a sustained capacity test nor a network latency forecast.
- The [shared quota test](crates/gateway/tests/http.rs) exercised Redis separately. Two instances admitted exactly five of 20 concurrent attempts at a limit of five. The counter survived an append-only database restart and a backend outage stopped forwarding.

## Investment case

The first customer to look for is an agent development team shipping a desktop or mobile app that needs diagnostics but cannot collect raw traces. The direct alternative is maintaining a separate local implementation and server endpoint with a custom permission check. A team that only needs a browser parser can get better latency with ordinary JavaScript.

A worthwhile pilot would instrument one real workflow on physical customer devices, measure integration effort against that direct alternative and compare bytes sent, offline completion, latency, memory and battery under sustained use. The open question is whether those gains are valuable enough for a team to pay for the integration. The tests establish technical feasibility. They do not establish demand, a general speed advantage or reliable offload savings on phones.
