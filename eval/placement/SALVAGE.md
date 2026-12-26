# What survives the learned-router experiment

[PR 6 at 125643e](https://github.com/heydaytime/truman/tree/125643e3659435ca0b903f96375d54badfa98199)
is the research archive. Leave it unmerged. From a checkout containing that
commit, `node eval/placement/audit.mjs` reads its 19 compressed live comparisons
directly from Git. It checks unique sessions, separates calibration calls and
reconciles the counters with individual timings.

The archive contains 6,125 sessions, 1,203,360 timed jobs and 168,480 practice
calls. These are repeated synthetic inputs across policies. **630,000** timed
jobs compare local scan and index algorithms. Across the other suites all
**52,200** explicit local pins succeeded. The 2,169 aggregate errors across
policies do not establish a local capacity problem. The old results can answer
questions about those fixtures, including the cost of unnecessary transfers.
They cannot tell us how often a real project needs another machine.

| Piece | Decision and independent purpose |
| --- | --- |
| Eligibility and timing history | Reuse main's [resource planner](../../crates/router/PLANNER.md) directly. It already filters memory, capabilities, GPU count and deadlines, then uses recent successful timings. No selector API needed. |
| Machine discovery | Keep the idea behind the experiment's boxes/src/machine.ts. Measure process CPU affinity, actual allocation limits and CUDA availability in worker preflight. Free host RAM or a GPU name alone cannot grant capacity. |
| Calibration | Reuse the known-answer fixture and explicit accounting from boxes/src/calibration.ts. Use bounded synthetic probes in the lab only. A generic JS loop rate cannot price every operation. |
| Measurement and history | Keep per-call wall time, separate service time, byte counts, verification, ordering and selected-only feedback. Store the trace as a file. Defer boxes/src/routing-db.ts until a second session actually needs persistence. |
| Evaluation | Retain verified paired trials and seeded order from boxes/bench. Separate capability tests from contests. Keep the archived scan/index study as an algorithm-selection example. |
| Shadow scoring | Retain the ability to score decisions against saved pairs offline. Reconsider live shadow hooks only if there is a competing policy. |
| Regression, neural models, width ranking, GPU training and exploration | Leave in the archive. Require an observed repeatable decision error, a cheap baseline and a fresh test before adding a predictor. No production probing or training. |

This extracts evidence and measurement techniques without adding an SDK
surface. A separate change to ship any of these pieces needs its own caller,
correctness tests and measured benefit. No result here authorizes changing the
default router.
