// Service-binding calls can finish without advancing a hosted clock. Use an external timer.
import assert from "node:assert/strict";
import { writeFile, mkdir } from "node:fs/promises";
import { localWorker } from "../test/platforms.mjs";

assert.deepEqual(process.argv.slice(2), [], "Local batch benchmark takes no service name");
const n = Number(process.env.BENCH_N ?? 31),
  warmups = 2;
assert(Number.isInteger(n) && n > 0 && n <= 1001);
const modes = ["control", "quickjs", "v8", "auto"];
const cases = [
  ["tiny", 16],
  ["sum", 16],
  ["16384", 16],
  ["32768", 16],
  ["100000", 8],
  ["1000000", 2],
];
function stats(samples) {
  const a = samples.toSorted((a, b) => a - b),
    p = (q) => +a[Math.ceil(samples.length * q) - 1].toFixed(4);
  return {
    n: a.length,
    median: p(0.5),
    p95: p(0.95),
    mean: +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(4),
  };
}
function expected(name, seed) {
  if (name === "tiny") return "42";
  if (name === "sum") return String(128 * 255 + 256 * seed);
  let value = seed;
  for (let i = 0; i < Number(name); i++) value = (value * 1664525 + 1013904223) % 4294967296;
  return String(value);
}
async function measure(probe) {
  const rows = cases.map(([name, count]) => ({
    name,
    count,
    choices: {},
    batchMs: Object.fromEntries(modes.map((k) => [k, []])),
  }));
  for (let r = 0; r < warmups + n; r++) {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[(r + i) % rows.length],
        { name, count } = row;
      for (let j = 0; j < modes.length; j++) {
        const mode = modes[(r * 2 + i + j) % modes.length];
        const start = performance.now();
        const batch = await probe.sample(r, mode, name, count);
        const wall = performance.now() - start;
        assert.equal(batch.length, count);
        for (const [index, { picked, output }] of batch.entries()) {
          if (mode === "control") {
            assert.equal(picked, "control");
            assert.equal(output, "0000000000");
            continue;
          }
          assert(["v8", "quickjs"].includes(picked));
          assert.equal(output, expected(name, 50001 + r * count + index));
          if (mode !== "auto") assert.equal(picked, mode);
          else if (r >= warmups) row.choices[picked] = (row.choices[picked] ?? 0) + 1;
        }
        if (r >= warmups) row.batchMs[mode].push(wall);
      }
    }
    if (r === 0 || r % 5 === 0) console.error("Validated round", r, "of", n + warmups);
  }
  for (const row of rows) {
    row.fasterPinnedRounds = { quickjs: 0, v8: 0 };
    for (let i = 0; i < n; i++)
      row.fasterPinnedRounds[row.batchMs.quickjs[i] < row.batchMs.v8[i] ? "quickjs" : "v8"]++;
    for (const mode of modes) row.batchMs[mode] = stats(row.batchMs[mode]);
  }
  return {
    method:
      "Outside wall clock per batch including one local Miniflare RPC. A local workerd probe evaluates each item serially. Control constructs inputs and returns placeholders without calling the service. Rotating cases and modes. Each output verified independently. No public routes.",
    n,
    warmups,
    rows,
  };
}
await mkdir("target", { recursive: true });
const worker = await localWorker('export {default,WorkspaceDO} from "../bench/edge-worker.mjs";');
try {
  const result = await measure(await worker.getWorker());
  await writeFile("target/local-batch.json", JSON.stringify(result, null, 2) + "\n");
} finally {
  await worker.dispose();
}
