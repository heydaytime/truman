// Run from the repository root. Measure the complete local RPC from outside workerd.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { arch, cpus, loadavg, platform } from "node:os";
import { openWorkerFixture } from "./worker-fixture.mjs";
import { modes, WorkerUsage } from "./worker-usage.mjs";

assert.deepEqual(process.argv.slice(2), [], "Local batch benchmark takes no service name");
const n = Number(process.env.BENCH_N ?? 24);
assert(Number.isSafeInteger(n) && n > 0 && n <= 101, "BENCH_N must be 1 through 101");
const warmups = 2;
const cases = [
  ["tiny", 16],
  ["sum", 16],
  ["16384", 16],
  ["32768", 16],
  ["100000", 8],
  ["1000000", 2],
];

function stats(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const p = (q) => +sorted[Math.ceil(sorted.length * q) - 1].toFixed(4);
  return { median: p(0.5), p95: p(0.95), samples: samples.map((v) => +v.toFixed(4)) };
}

function expected(name, seed) {
  if (name === "tiny") return "42";
  if (name === "sum") return String(128 * 255 + 256 * seed);
  let value = seed;
  for (let i = 0; i < Number(name); i++) value = (value * 1664525 + 1013904223) % 4294967296;
  return String(value);
}

async function measure(probe) {
  const usage = new WorkerUsage();
  const rows = cases.map(([name, count]) => ({
    name,
    count,
    choices: {},
    batchMs: Object.fromEntries(modes.map((mode) => [mode, []])),
  }));
  async function sample(row, round, mode, count) {
    const { name } = row;
    const start = performance.now();
    const batch = await probe.sample(round, mode, name, count);
    const wall = performance.now() - start;
    assert.equal(batch.length, count);
    for (const [i, item] of batch.entries()) {
      usage.record(mode, item);
      const reference = mode === "control" ? "0000000000" : expected(name, 50001 + round * count + i);
      assert.equal(item.output, reference, `Wrong output: ${mode} ${name} ${round} ${i}`);
      if (mode === "auto" && round >= warmups)
        row.choices[item.picked] = (row.choices[item.picked] ?? 0) + 1;
    }
    return wall;
  }

  // Separate first use of each program from repeated calls. Loop sizes share one program.
  const firstUseMs = {};
  for (const row of rows.slice(0, 3)) {
    const times = (firstUseMs[row.name] = {});
    for (const mode of modes) times[mode] = +(await sample(row, 0, mode, 1)).toFixed(4);
  }
  for (let r = 0; r < warmups + n; r++) {
    for (let i = 0; i < rows.length; i++) {
      const index = (r + i) % rows.length;
      const row = rows[index];
      for (let j = 0; j < modes.length; j++) {
        const mode = modes[(r + index + j) % modes.length];
        const ms = await sample(row, r, mode, row.count);
        if (r >= warmups) row.batchMs[mode].push(ms);
      }
    }
  }
  for (const row of rows) {
    const times = row.batchMs;
    row.stableFasterThanFreshDirect = times.stable.filter((ms, i) => ms < times["fresh-direct"][i]).length;
    for (const mode of modes) times[mode] = stats(times[mode]);
  }
  const accounting = usage.report();
  const calls = (warmups + n) * cases.reduce((sum, [, count]) => sum + count, 0) + 3;
  for (const mode of modes) assert.equal(accounting.byMode[mode].executions, calls);
  assert.equal(accounting.byMode.auto.creations, 0, "Automatic routing must never create a Dynamic Worker");
  assert.equal(accounting.byMode.stable.creations, 3);
  assert.equal(accounting.byMode["fresh-direct"].observedBoots, calls);
  return { n, warmups, firstUseMs, rows, accounting };
}

const web = createRequire(new URL("../../web/package.json", import.meta.url));
await mkdir("target", { recursive: true });
const worker = await openWorkerFixture();
try {
  const result = {
    method: "Local workerd. One host RPC per serial batch, including input construction and return. First use is one item per program on an initialized host. Rotating sizes and modes. No baseline subtraction. Creation model includes first use and warmups.",
    environment: {
      platform: platform(), arch: arch(), cpu: cpus()[0].model, node: process.version,
      rust: execFileSync("rustc", ["-V"], { encoding: "utf8" }).trim(),
      miniflare: web("miniflare/package.json").version,
      workerd: web("workerd/package.json").version,
      startLoad: loadavg(),
    },
    ...(await measure(await worker.getWorker())),
    endLoad: loadavg(),
  };
  await writeFile("target/local-batch.json", JSON.stringify(result, null, 2) + "\n");
  console.table(result.accounting.byMode);
} finally {
  await worker.dispose();
}
