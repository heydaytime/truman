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
```

The command accepts `[auto|cpu|gpu|verify] [rows] [queries] [k]`. Defaults are
`auto 16384 8 5`, with k capped by the row count. Limits are 1,048,576 rows,
256 queries, 16,777,216 pairs and 64 hits per query.

- `cpu` skips GPU discovery. Truman reserves up to 32 CPU lanes. Each lane scans
  disjoint rows using `Execution::parallel_map` and retains its k best matches
  per query. The host merges those short lists.
- `gpu` requires an available OpenCL GPU. A two-dimensional kernel computes
  every signed dot product. The host ranks the returned scores. The first
  compatible GPU is used. An OpenCL CPU driver alone does not qualify.
- `auto` allows either implementation. The planner considers the workload,
  CPU lanes, GPU memory and **illustrative** runtime estimates. Missing GPU
  support is reported in `gpuUnavailable`. A selected executor's failure is
  returned to the caller without retrying on another processor.
- `verify` forces both paths and exits unsuccessfully on any mismatch. The
  hardware test also compares every intermediate score on an uneven grid.

The deterministic fixture contains 64 signed bytes per vector. Products
accumulate in signed 32-bit integers, with a maximum absolute sum of 1,048,576.
Each JSON `rankings` entry contains `[row, score]` pairs sorted by decreasing
score, then increasing row ID. With `cpu 3 1 3` the first query returns
`[[0,1032256],[1,1032256],[2,-1040384]]` on any supported host.

`elapsedMs` measures the selected dispatch through ranking. It excludes fixture
generation, discovery and JSON output. GPU time includes creating the context,
building the kernel and both transfers. The driver may cache its compilation.
In verification mode `elapsedMs` belongs to the GPU, and `cpuElapsedMs` is
the CPU run. One invocation does not calibrate the placement estimates.
