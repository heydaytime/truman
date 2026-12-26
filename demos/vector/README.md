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
