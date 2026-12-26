# Exact local vector search

A single application registers two trusted implementations with Truman's Rust
dispatcher. Both keep the corpus and query data on the device. This optional
workspace loads OpenCL dynamically. The main Truman build has no OpenCL dependency.

```sh
cd demos/vector
cargo test --locked
cargo run --locked --release -- cpu 3 1 3
cargo run --locked --release -- auto 16384 8 5

# Requires a GPU with a working OpenCL driver and compiler.
cargo test --locked -- --include-ignored
cargo run --locked --release -- verify 16384 8 5
BENCH_N=201 cargo run --locked --release -- measure 262144 64 5
```

The command accepts `[auto|cpu|gpu|verify|measure] [rows] [queries] [k]`. Defaults are
`auto 16384 8 5`, with k capped by the row count. Limits are 1,048,576 rows,
256 queries, 16,777,216 pairs and 64 hits per query.

- `cpu` skips GPU discovery. Truman reserves up to 32 CPU lanes. Each lane scans
  disjoint rows using `Execution::parallel_map` and retains its k best matches
  per query. The host merges those short lists.
- `gpu` requires an available OpenCL GPU. A two-dimensional kernel scans
  disjoint sets of rows and retains the best k hits per lane and query.
  Only those candidates cross back to the host for the final merge. The
  first compatible GPU is used. An OpenCL CPU driver alone does not qualify.
- `auto` allows either implementation. The planner considers the workload,
  CPU lanes, GPU memory and **illustrative** runtime estimates. Missing GPU
  support is reported in `gpuUnavailable`. A selected executor's failure is
  returned to the caller without retrying on another processor.
- `verify` forces both paths and exits unsuccessfully on any mismatch. The
  hardware test also compares every intermediate score on an uneven grid.
- `measure` verifies both paths, then reuses a prepared index for one corpus,
  batch shape and k. Four warmups precede `BENCH_N` pairs of calls (default
  101). The CPU and GPU alternate going first. Each result must exactly match
  the reference. A final automatic dispatch uses session timings and reports
  the plan under `automatic`. Driver allocations and the corpus are released
  when the index is dropped. Keep a distinct index per customer.

The deterministic fixture contains 64 signed bytes per vector. Products
accumulate in signed 32-bit integers, with a maximum absolute sum of 1,048,576.
Each JSON `rankings` entry contains `[row, score]` pairs sorted by decreasing
score, then increasing row ID. With `cpu 3 1 3` the first query returns
`[[0,1032256],[1,1032256],[2,-1040384]]` on any supported host.

`elapsedMs` measures the selected dispatch through ranking. It excludes fixture
generation, discovery and JSON output. GPU time includes creating the context,
building the kernel and both transfers. The driver may cache its compilation.
In verification and measurement modes `elapsedMs` belongs to the first GPU
call, and `cpuElapsedMs` to the first CPU call. `warmGpuMs` includes upload
of the query batch, kernel execution, transfer of the reduced candidates
and their final merge. The corpus, queue, kernel and device buffers persist
between calls. The CPU also reuses its in-memory corpus. See the [measurements](../../STACK-MEASUREMENTS.md).

## Collect paired routing traces

From the repository root, with a working OpenCL GPU, run the hardware tests
and two sweeps of the same generated requests with different CPU budgets.

```sh
cargo test --manifest-path demos/vector/Cargo.toml --locked --release -- --include-ignored
BENCH_SOURCE=studio BENCH_N=8 BENCH_SEED=120 cargo run --manifest-path demos/vector/Cargo.toml \
  --locked --release -- trace --out target/vector.jsonl
BENCH_SOURCE=studio BENCH_N=8 BENCH_SEED=120 BENCH_CPU_SLOTS=1 cargo run \
  --manifest-path demos/vector/Cargo.toml --locked --release -- trace --out target/vector-one.jsonl
```

The trace command requires a new output path. It emits one summary on stdout.
Each JSONL row contains the unpinned options in planner order and two timed
dispatches in execution order. An error or unequal top-five rankings ends the
run. Only load a file from a successful run. Both routes are local. The trace
contains metadata and timings, never the vectors or results.

The sweep starts with two calibration shapes for up to four rounds. Then each
of `BENCH_N` rounds (default 8) covers six other shapes from 1,024 rows and
one query to 262,144 rows and 64 queries. Each shape gets a new corpus, a
cold index and a second request against that prepared index. Cold time
includes GPU setup and corpus upload. Driver compilation caches may persist.
The CPU uses the in-memory corpus in both cases. Seeded shuffling varies
shape order and balances CPU-first and GPU-first runs independently for
each shape and temperature. The dispatcher clears history after every pin.
The demo's illustrative cost estimates stay fixed throughout.

The CPU partitions the corpus rows. Each shard reads every query. In
these native traces `invocations` counts logical row shards at the CPU
option's planned lane width. This differs from Box batches, where each item
is a separate handler call. Both `bytes` and `largestInputBytes` count the
entire query buffer. Divide by 64 to recover the query count. Work units
count row-query pairs. `BENCH_CPU_SLOTS` limits CPU slots and labels the condition
in the trace. A one-slot sweep measures the effect of limiting this job's CPU
parallelism. It does not simulate competing traffic. `BENCH_SOURCE` names
the source machine. Set `BENCH_SESSION` to override the generated session ID
with a unique name for each file.

## Check a live native choice

To compare the built-in planner with the compact model on identical
requests, keep the seed, number of rounds and CPU slot budget fixed.
The model runs in Rust. It needs no Python process or network service.

```sh
cargo build --manifest-path demos/vector/Cargo.toml --locked --release
BENCH_N=8 BENCH_SEED=220 demos/vector/target/release/truman-vector trace \
  --out target/vector-model.jsonl --model eval/routing/distilled.json
BENCH_N=8 BENCH_SEED=220 demos/vector/target/release/truman-vector trace \
  --out target/vector-auto.jsonl --strategy auto
```

Use `--strategy cpu` or `--strategy gpu` for fixed destinations. The selected
dispatch runs before the two comparison calls and must agree with both.
It uses its own index and dispatcher. Each warm trial starts with a fresh
index prepared by a checked all-zero request, followed by a history reset.
This gives every strategy the same starting state regardless of its cold
choice. The driver may cache compilation across calls.

In each trial, `auto` records the selected dispatch. The optional `ranking`
contains predictions aligned to the eligible options and a zero-based
selection index. `live.selectedMs` totals those dispatches including ranking
and admission. The report lists model loading and warm-index preparation
separately. The outer timer covers the whole sweep including the paired
checks and excludes loading the model. Each row carries `sessionRows` so
a reader can detect a truncated file.
