// Run after the package build with node --expose-gc boxes/bench/storage.mjs.
// For a short correctness check set BENCH_BOXES=3 BENCH_N=3. TMPDIR selects the SQLite filesystem.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statfsSync } from "node:fs";
import { availableParallelism, cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const n = Number(process.env.BENCH_N ?? 101);
const maximum = Number(process.env.BENCH_BOXES ?? 1000);
assert(Number.isSafeInteger(n) && n >= 1 && n <= 100_000, "BENCH_N must be an integer from 1 through 100000");
assert(
  Number.isSafeInteger(maximum) && maximum >= 1 && maximum <= 10_000,
  "BENCH_BOXES must be an integer from 1 through 10000",
);
assert(globalThis.gc, "Start Node with --expose-gc");
const warmups = Math.min(n, 8);
const small = 64;
const burstSize = 16;
const storageBytes = 4 * 1024 * 1024;
const limits = { storageBytes, maxCalls: 0, maxToolBytes: 0 };
const policy = { localOnly: true };
const now = () => performance.now();

function stats(values) {
  assert(values.length > 0 && values.every((v) => Number.isFinite(v) && v >= 0));
  const sorted = values.toSorted((a, b) => a - b);
  const rank = (fraction) => sorted[Math.ceil(fraction * sorted.length) - 1];
  const middle = sorted.length >> 1;
  return {
    count: sorted.length,
    median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    p95: rank(0.95),
    p99: rank(0.99),
  };
}

function check(receipt, expected, revision) {
  assert.equal(receipt.output, expected);
  assert.equal(receipt.revision, revision);
  assert.equal(receipt.outputBytes, Buffer.byteLength(expected));
  assert.equal(receipt.decision.implementation, "quickjs");
  assert.equal(receipt.decision.local, true);
  assert.equal(receipt.calls.length, 0);
}

async function memory() {
  // Leave the prior turn before GC to drop temporary Promise results and weak references.
  await setImmediate();
  globalThis.gc();
  await setImmediate();
  globalThis.gc();
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
  return {
    rss,
    heapUsed,
    external,
    arrayBuffers,
    peakRss: process.resourceUsage().maxRSS * 1024,
  };
}

const delta = (point, base) => ({
  rss: point.rss - base.rss,
  heapUsed: point.heapUsed - base.heapUsed,
  external: point.external - base.external,
  arrayBuffers: point.arrayBuffers - base.arrayBuffers,
});

async function exercise(boxes) {
  for (const [id, box] of boxes.entries()) {
    const marker = String(id);
    const receipt = await box.run('write("id", ' + JSON.stringify(marker) + '); console.log(read("id"))');
    check(receipt, marker, 1);
  }
  // Verify each marker after all writes so shared or overwritten state is detected.
  for (const [id, box] of boxes.entries()) {
    assert.equal(await box.workspace.readText("id"), String(id));
    assert.equal(box.history().length, 1);
  }
}

async function destroy(boxes) {
  while (boxes.length) await boxes.pop().destroy();
}

async function footprint(count, { createTruman, memoryWorkspace }) {
  const initial = await memory();
  let host = await createTruman({ workers: 1, idleMs: 300_000 });
  const open = () => host.box({ workspace: memoryWorkspace({ maxBytes: storageBytes }), limits, policy });
  const created = await memory();
  const boxes = [];
  let baseline, idle, exercised, destroyed;
  try {
    for (let i = 0; i < warmups; i++) boxes.push(open());
    await exercise(boxes);
    await destroy(boxes);
    baseline = await memory();
    for (let i = 0; i < count; i++) boxes.push(open());
    idle = await memory();
    await exercise(boxes);
    exercised = await memory();
    await destroy(boxes);
    destroyed = await memory();
  } finally {
    await host.close();
    host = undefined;
  }
  const closed = await memory();
  return {
    boxes: count,
    bytes: { initial, created, baseline, idle, exercised, destroyed, closed },
    growthFromWarmBytes: {
      idle: delta(idle, baseline),
      exercised: delta(exercised, baseline),
      destroyed: delta(destroyed, baseline),
    },
    closedVsInitialBytes: delta(closed, initial),
  };
}

// Change the digest on every invocation, forcing a real full-file rewrite rather than a metadata-only commit.
// Both the initial counter and the marker at the end are read back by every subsequent invocation.
const script = [
  'const data = read("state", {bytes:true});',
  "const view = new DataView(data.buffer, data.byteOffset, data.byteLength);",
  "const count = view.getUint32(0), id = view.getUint32(4);",
  'if (data[data.length - 1] !== ((count ^ id) & 255)) throw Error("Invalid previous write");',
  "view.setUint32(0, count + 1);",
  "data[data.length - 1] = ((count + 1) ^ id) & 255;",
  'write("state", data);',
  "console.log(count + 1, id, data.length);",
].join("\n");
function state(size, count, id) {
  const data = Uint8Array.from({ length: size }, (_, i) => (i * 31 + id) & 255);
  const view = new DataView(data.buffer);
  view.setUint32(0, count);
  view.setUint32(4, id);
  data[size - 1] = (count ^ id) & 255;
  return data;
}
const expected = (count, id, size) => [count, id, size].join(" ");

async function persistent(backend, size, { createTruman, memoryWorkspace, sqliteWorkspace }) {
  const { startBoxServer } = await import("../dist/server.js");
  const { BoxClient } = await import("../dist/client.js");
  const directory = backend === "memory" ? undefined : mkdtempSync(join(tmpdir(), "truman-storage-"));
  const token = randomBytes(32).toString("base64url");
  const service = backend === "loopback";
  let host, box;
  try {
    const start = now();
    host = service
      ? await startBoxServer({ directory, credentials: { bench: token }, limits: { storageBytes } })
      : await createTruman({ workers: 1, target: "server" });
    const started = now();
    if (service) {
      box = await new BoxClient({ url: host.url, token }).open("state");
    } else {
      const options = { maxBytes: storageBytes };
      const workspace = directory
        ? sqliteWorkspace(join(directory, "state.db"), options)
        : memoryWorkspace(options);
      box = host.box({ workspace, limits, policy });
    }
    const opened = now();
    const files = service ? box : box.workspace;
    await files.write("state", state(size, 0, 0));
    const seeded = now();
    let count = 0;
    async function run() {
      const before = now();
      const receipt = await box.run(script);
      const elapsed = now() - before;
      count++;
      check(receipt, expected(count, 0, size), count + 1);
      return elapsed;
    }
    const firstRunMs = await run();
    for (let i = 0; i < warmups; i++) await run();
    const samples = [];
    for (let i = 0; i < n; i++) samples.push(await run());
    assert.deepEqual(await files.read("state"), state(size, count, 0));
    return {
      backend,
      fileBytes: size,
      filesystemType: directory ? statfsSync(directory).type : null,
      hostStartMs: started - start,
      openMs: opened - started,
      seedMs: seeded - opened,
      firstRunMs,
      warmMs: stats(samples),
    };
  } finally {
    try {
      if (!service) await box?.close();
    } finally {
      try {
        await host?.close();
      } finally {
        if (directory) rmSync(directory, { recursive: true, force: true });
      }
    }
  }
}

// Instrument the normal Node pool only inside this short-lived burst process. A dispatch that occurs
// before engine.execute returns a Promise did not wait for another request to release a worker.
async function bursts(workers, { nodeEngine, Truman, Planner, verifiedModule, memoryWorkspace }) {
  const { routerDigest, interpreterDigest } = await import("../dist/digests.mjs");
  const load = (path, hash) =>
    verifiedModule(new Uint8Array(readFileSync(new URL(path, import.meta.url))), hash);
  const router = await load("../dist/router.wasm", routerDigest);
  const interpreter = await load("../dist/quickjs.wasm", interpreterDigest);
  const engine = nodeEngine(interpreter, { workers, queue: burstSize });
  const markers = new WeakMap();
  const dispatch = [],
    delayed = [],
    latencies = [],
    batch = [];
  const used = new Set();
  const host = new Truman(new Planner(router), [
    {
      ...engine,
      execute(request, ...rest) {
        const mark = { start: now(), pending: false };
        markers.set(request, mark);
        const promise = engine.execute(request, ...rest);
        mark.pending = true;
        return promise;
      },
    },
  ]);
  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (message, ...rest) {
    if (message?.type === "run") {
      const mark = markers.get(message.request);
      assert(mark, "Expected exactly one worker dispatch per job");
      const elapsed = now() - mark.start;
      markers.delete(message.request);
      used.add(this.threadId);
      dispatch.push(elapsed);
      if (mark.pending) delayed.push(elapsed);
    }
    return post.call(this, message, ...rest);
  };
  const boxes = [];
  try {
    for (let id = 0; id < burstSize; id++) {
      const workspace = memoryWorkspace({ maxBytes: storageBytes });
      await workspace.write("state", state(small, 0, id));
      boxes.push(host.box({ workspace, limits, policy }));
    }
    let count = 0;
    async function run() {
      const start = now();
      const results = await Promise.all(
        boxes.map(async (box) => {
          const before = now();
          const receipt = await box.run(script);
          return { receipt, elapsed: now() - before };
        }),
      );
      const duration = now() - start;
      count++;
      for (const [id, { receipt, elapsed }] of results.entries()) {
        check(receipt, expected(count, id, small), count + 1);
        latencies.push(elapsed);
      }
      return duration;
    }
    const firstBurstMs = await run();
    for (let i = 0; i < warmups; i++) await run();
    dispatch.length = delayed.length = latencies.length = 0;
    used.clear();
    for (let i = 0; i < n; i++) batch.push(await run());
    const jobs = n * burstSize;
    assert.equal(dispatch.length, jobs);
    assert.equal(latencies.length, jobs);
    assert(used.size > 0 && used.size <= workers);
    for (const [id, box] of boxes.entries())
      assert.deepEqual(await box.workspace.read("state"), state(small, count, id));
    const wallMs = batch.reduce((sum, value) => sum + value, 0);
    return {
      workers,
      workersObserved: used.size,
      boxes: burstSize,
      fileBytes: small,
      firstBurstMs,
      jobs,
      jobsPerSecond: (jobs * 1000) / wallMs,
      batchMs: stats(batch),
      requestMs: stats(latencies),
      submitToDispatchMs: stats(dispatch),
      queuedJobs: delayed.length,
      queuedSubmitToDispatchMs: delayed.length ? stats(delayed) : null,
    };
  } finally {
    Worker.prototype.postMessage = post;
    try {
      await destroy(boxes);
    } finally {
      await host.close();
    }
  }
}

function child(...args) {
  const path = fileURLToPath(import.meta.url);
  const raw = execFileSync(process.execPath, ["--expose-gc", path, ...args.map(String)], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  return JSON.parse(raw);
}
function report() {
  const counts = [1, 100, 1000].filter((count) => count < maximum).concat(maximum);
  return {
    environment: {
      node: process.version,
      v8: process.versions.v8,
      sqlite: process.versions.sqlite,
      platform: process.platform,
      arch: process.arch,
      cpu: cpus()[0]?.model,
      availableCpus: availableParallelism(),
    },
    settings: { warmSamples: n, warmups, counts, engine: "quickjs", limits },
    methodology: {
      isolation:
        "Fresh process per row. First run excludes host startup, Box opening and file seeding. Warm samples exclude first run and warmups. p95 and p99 use nearest rank.",
      memory:
        "Bytes after two main-thread GCs. Process RSS includes workers. Peak RSS is the cumulative process high-water mark. Heap and external are main-thread only. Array buffers overlap external. Signed growth can be noisy, especially for a single Box.",
      footprint:
        "Initial after Node SDK import. Created before worker startup. Baseline after exercising and destroying warmup Boxes on one shared worker. Idle Boxes are empty. Exercised Boxes each hold one unique marker and one history entry. Destroyed retains the runtime. Closed releases it.",
      persistence:
        "A script reads one binary file, updates a counter and final byte, rewrites the full file and prints a receipt. Sequential calls include planning, execution and commit. SQLite uses TMPDIR with WAL and FULL synchronous mode. Loopback uses the authenticated HTTP client and server in one process, no TLS. Only code and receipts cross HTTP after seeding.",
      burst:
        "Repeated simultaneous batches on 16 independent memory Boxes. Throughput divides jobs by summed batch wall time, excluding validation. Submit-to-dispatch spans engine.execute to Worker.postMessage including pool bookkeeping, excluding planning, transport and worker execution. Queued jobs were dispatched asynchronously.",
      verification:
        "Every script checks the previous marker. Every output and revision is checked. Each final file is compared byte for byte.",
    },
    footprint: counts.map((count) => child("footprint", count)),
    persistent: ["memory", "sqlite", "loopback"].flatMap((backend) =>
      [small, 128 * 1024].map((size) => child("persistent", backend, size)),
    ),
    bursts: [1, 4].map((workers) => child("bursts", workers)),
  };
}

const [mode, a, b] = process.argv.slice(2);
let result;
if (!mode) result = report();
else {
  const sdk = await import("../dist/node.js");
  if (mode === "footprint") result = await footprint(Number(a), sdk);
  else if (mode === "persistent") result = await persistent(a, Number(b), sdk);
  else if (mode === "bursts") result = await bursts(Number(a), sdk);
  else throw new Error("Unknown storage benchmark case");
}
process.stdout.write(JSON.stringify(result, null, 2) + "\n");
