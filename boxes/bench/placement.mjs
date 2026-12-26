// Use only the built-in deterministic test route and the signed package.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { availableParallelism, cpus, loadavg } from "node:os";
import { createInterface } from "node:readline";
import { createTruman, verifiedModule, workerHandler, remoteHandler } from "@truman/box/node";

const n = Number(process.env.BENCH_N ?? 101);
assert.ok(Number.isInteger(n) && n > 0 && n <= 1001);
const network = process.argv.includes("--cloudflare");
const batch = process.argv.includes("--batch");
assert(!(batch && network), "The batch sweep uses only the dedicated test host");
const cloud = "https://truman-invoices.belose-mihir.workers.dev";
if (network) assert.ok(process.env.TRUMAN_TOKEN, "A private Truman test token is required");
const pin = process.env.TRUMAN_RELEASE_PUBLIC_KEY ?? (await readFile("deploy/pilot.pub", "utf8")).trim();
const { digest } = JSON.parse(await readFile("dist/itinerary/manifest.json"));
const mod = await verifiedModule(await readFile("dist/itinerary/itinerary.wasm"), digest);
const runtime = await createTruman();
const tunnel = process.env.TRUMAN_BENCH_RELAY;
if (tunnel && !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(tunnel)) throw Error("Expected private loopback tunnel");
const localKey = tunnel ? process.env.TRUMAN_BENCH_KEY : randomBytes(32).toString("hex");
assert.ok(localKey, "Missing ephemeral test key");
const startLoad = loadavg();
const proc = tunnel
  ? undefined
  : spawn("target/release/truman-host", ["dist", "127.0.0.1:0"], {
      env: { TRUMAN_RELEASE_PUBLIC_KEY: pin, TRUMAN_TOKEN: localKey },
      stdio: ["ignore", "ignore", "pipe"],
    });
const exited = proc && once(proc, "exit");
const timer = proc && setTimeout(() => proc.kill(), 30000);
async function start() {
  if (tunnel) return tunnel;
  for await (const line of createInterface({ input: proc.stderr })) {
    const url = line.match(/listening on (http:\/\/127\.0\.0\.1:[0-9]+)/);
    if (url) return url[1];
    console.error(line);
  }
  throw Error("Truman host could not start");
}
function stats(values) {
  const a = [...values].sort((a, b) => a - b);
  assert.ok(a.length && a.every((x) => Number.isFinite(x) && x >= 0));
  const p = (q) => +a[Math.ceil(q * a.length) - 1].toFixed(5);
  return {
    n: a.length,
    median: p(0.5),
    p95: p(0.95),
    p99: p(0.99),
    mean: +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(5),
  };
}
function units({ points }) {
  const m = points.length - 1;
  return m * m * 2 ** m;
}
function generate(count, seed) {
  return {
    points: Array.from({ length: count }, (_, i) => ({
      x: i * (100 + (seed % 37)),
      y: (seed + i * 41) % 137,
    })),
  };
}
function verify(result, input) {
  const { distance, order } = result;
  assert.equal(order.length, input.points.length + 1);
  assert.equal(order[0], 0);
  assert.equal(order.at(-1), 0);
  assert.equal(new Set(order.slice(1)).size, input.points.length);
  let sum = 0;
  for (let j = 1; j < order.length; j++) {
    const a = input.points[order[j]],
      b = input.points[order[j - 1]];
    sum += Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
  }
  assert.equal(sum, distance);
}
async function measurements(origin) {
  const workers = batch ? Math.min(4, availableParallelism()) : 1;
  const slots = batch ? (tunnel ? 8 : Math.min(8, availableParallelism())) : 1;
  const handlers = [
    workerHandler(
      { local: true, target: "device", implementation: "wasm", memoryMiB: Math.max(64, 32 * workers) },
      mod,
      {
        workers,
        idleMs: 120000,
      },
    ),
    remoteHandler(
      {
        local: false,
        target: tunnel ? "home" : "loopback",
        implementation: "wasmtime",
        memoryMiB: Math.max(64, 32 * slots),
        ...(batch ? { slots, cpus: slots, maxParallelism: slots, requiredMemoryMiB: 32 } : {}),
      },
      { digest, origin, token: () => localKey },
    ),
  ];
  if (network) {
    const live = await fetch(cloud + "/health", { signal: AbortSignal.timeout(10000), redirect: "error" });
    assert.equal(live.status, 200);
    assert.equal((await live.json()).tasks.itinerary, digest);
    handlers.push(
      remoteHandler(
        { local: false, target: "cloudflare", implementation: "wasm", memoryMiB: 64 },
        { digest, origin: cloud, token: () => process.env.TRUMAN_TOKEN },
      ),
    );
  }
  const targets = handlers.map((h) => h.profile.target);
  const policy = { maxRemoteBytes: batch ? 16384 : 4096, deadlineMs: 5000 };
  const calibrationTask = runtime.task(handlers, { policy, workUnits: units, ttlMs: 0 });
  const endpoints = [6, 16];
  const calibration = Object.fromEntries(targets.map((k) => [k, [[], []]]));
  const trials = Math.min(11, n);
  for (let r = -1; r < trials; r++) {
    for (const i of [0, 1]) {
      const input = generate(endpoints[i], r + 10000);
      let reference;
      for (const target of targets) {
        const result = await calibrationTask.run(input, { target });
        verify(result.value, input);
        reference ??= result.value;
        assert.deepEqual(result.value, reference);
        if (r >= 0) calibration[target][i].push(result.elapsedMs);
      }
    }
  }
  const [small, large] = endpoints.map((m) => units(generate(m, 0)));
  const profiles = handlers.map((h) => {
    const [lo, hi] = calibration[h.profile.target].map((a) => stats(a).median);
    const msPerUnit = Math.max(0, (hi - lo) / (large - small));
    return { ...h.profile, baseMs: Math.max(0, lo - msPerUnit * small), msPerUnit };
  });
  const calibrated = handlers.map((h, i) => ({ ...h, profile: profiles[i] }));
  const auto = runtime.task(calibrated, { policy, workUnits: units });
  const pinned = batch ? runtime.task(calibrated, { policy, workUnits: units, ttlMs: 0 }) : calibrationTask;
  const cases = batch
    ? [4, 16].flatMap((count) => [8, 16].map((stops) => ({ count, stops })))
    : [8, 11, 13, 14, 15, 16].map((stops) => ({ stops }));
  const modes = [...targets, "auto"];
  const results = cases.map((shape) => ({
    ...shape,
    ...(batch ? { lanes: {} } : {}),
    ms: Object.fromEntries(modes.map((k) => [k, []])),
    picked: {},
    measured: 0,
    remoteBytes: 0,
  }));
  // Initialize all lanes without teaching the auto planner about any evaluation input.
  if (batch)
    for (const target of targets) {
      const inputs = Array.from({ length: 16 }, (_, i) => generate(8, 20000 + i));
      const warm = await pinned.batch(inputs, 8, { target });
      assert.equal(warm.decision.parallelism, target === "device" ? workers : slots);
      warm.value.forEach((result, i) => verify(result, inputs[i]));
    }
  for (let r = 0; r < n; r++) {
    for (let j = 0; j < cases.length; j++) {
      const cell = results[(r + j) % cases.length];
      const input = batch
        ? Array.from({ length: cell.count }, (_, i) => generate(cell.stops, 1 + 16 * r + i))
        : generate(cell.stops, r + 1);
      let reference;
      for (let i = 0; i < modes.length; i++) {
        const mode = modes[(i + r + j) % modes.length];
        const task = mode === "auto" ? auto : pinned;
        const opts = mode === "auto" ? {} : { target: mode };
        const result = batch ? await task.batch(input, 8, opts) : await task.run(input, opts);
        if (batch) {
          assert.equal(result.value.length, cell.count);
          result.value.forEach((value, i) => verify(value, input[i]));
          const key = mode + "-" + result.decision.parallelism;
          cell.lanes[key] = (cell.lanes[key] ?? 0) + 1;
        } else verify(result.value, input);
        reference ??= result.value;
        assert.deepEqual(result.value, reference);
        if (mode === "auto") {
          const key = result.decision.target;
          cell.picked[key] = (cell.picked[key] ?? 0) + 1;
          cell.measured += Number(result.decision.measured);
          cell.remoteBytes += result.sentBytes;
        } else assert.equal(result.decision.target, mode);
        cell.ms[mode].push(result.elapsedMs);
      }
    }
  }
  for (const cell of results) {
    cell.ms = Object.fromEntries(modes.map((k) => [k, stats(cell.ms[k])]));
    cell.fastestMedian = targets.reduce((k, t) => (cell.ms[k].median < cell.ms[t].median ? k : t));
    cell.ratioToBestMedian = +(cell.ms.auto.median / cell.ms[cell.fastestMedian].median).toFixed(3);
  }
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpu: cpus()[0].model,
    parallelism: availableParallelism(),
    startLoad,
    endLoad: loadavg(),
    digest,
    trials,
    profiles,
    results,
    methodology:
      (batch
        ? "Each sample is a parallel batch on one destination. Up to four local workers and eight host slots. "
        : "") +
      "Sequential. Real signed itinerary module, 6- and 16-stop calibration, disjoint inputs for evaluation. Rotating mode and size. Every route and length checked. Warm local worker with fresh instances, authenticated loopback, optional direct authenticated Cloudflare over HTTPS. No gateway in this test. Automatic sees only its own observations. Elapsed from SDK includes planning." +
      (tunnel
        ? " The loopback tunnel forwards to a different physical host."
        : " Local and loopback share one physical host."),
  };
}
try {
  const url = await start();
  clearTimeout(timer);
  console.log(JSON.stringify(await measurements(url), null, 2));
} finally {
  clearTimeout(timer);
  if (proc?.exitCode === null) proc.kill();
  await exited;
  await runtime.close();
}
