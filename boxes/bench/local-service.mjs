import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile, mkdir } from "node:fs/promises";
import { localWorker } from "../test/platforms.mjs";

const holdout = process.argv[2] === "--holdout";
assert.deepEqual(process.argv.slice(2), holdout ? ["--holdout"] : [], "Use only --holdout or no arguments");
const repetitions = Number(process.env.BENCH_N ?? 51);
assert(Number.isInteger(repetitions) && repetitions > 0 && repetitions <= 501);
const modes = ["quickjs", "v8", "auto"];
const steps = holdout
  ? [1024, 24576, 40960, 49152, 61440, 81920, 524288]
  : [128, 16384, 32768, 100000, 1000000];
const warmups = 3;

async function smoke(service) {
  const id = "probe_" + randomUUID().replaceAll("-", "");
  try {
    const first = await service.run(id, 'write("key","42")', { metered: true });
    assert.equal(first.decision.implementation, "quickjs");
    assert.equal(first.revision, 1);
    await assert.rejects(async () =>
      service.run(id, 'write("key","0"); throw Error("cancel")', { implementation: "v8", allowDynamicWorker: true }),
    );
    const second = await service.run(id, 'console.log(read("key"))', { implementation: "v8", allowDynamicWorker: true });
    assert.equal(second.decision.implementation, "v8");
    assert.equal(second.output, "42");
    assert.equal(second.revision, 2);
    await service.destroy(id);
    assert.equal((await service.run(id, "console.log(list())")).output, "[]");
  } finally {
    await service.destroy(id);
  }
}

function stats(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const p = (q) => +sorted[Math.ceil(sorted.length * q) - 1].toFixed(4);
  return {
    n: sorted.length,
    median: p(0.5),
    p95: p(0.95),
    p99: p(0.99),
    mean: +(samples.reduce((a, b) => a + b, 0) / samples.length).toFixed(4),
  };
}

async function measure(service) {
  const rows = steps.map((workUnits) => ({
    workUnits,
    choices: {},
    ms: Object.fromEntries(modes.map((m) => [m, []])),
  }));
  const code =
    'let [n,steps]=JSON.parse(read("input.json")); for(let i=0;i<steps;i++) n=(Math.imul(n,1664525)+1013904223)>>>0; console.log(n)';
  for (let r = 0; r < warmups + repetitions; r++) {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[(r + i) % rows.length],
        { workUnits } = row;
      const seed = (holdout ? 100001 : 1) + rows.length * r + i;
      let expected = seed;
      for (let j = 0; j < workUnits; j++) expected = (expected * 1664525 + 1013904223) % 4294967296;
      for (let lane = 0; lane < modes.length; lane++) {
        const mode = modes[(r + i + lane) % modes.length];
        const options = mode === "auto" ? { workUnits } : { implementation: mode, workUnits, allowDynamicWorker: mode === "v8" };
        const start = performance.now();
        const result = await service.evaluate({ code, input: [seed, workUnits] }, options);
        const ms = performance.now() - start;
        const picked = result.decision.implementation;
        assert.equal(result.output, String(expected));
        if (mode !== "auto") assert.equal(picked, mode);
        if (r < warmups) continue;
        row.ms[mode].push(ms);
        if (mode === "auto") row.choices[picked] = (row.choices[picked] ?? 0) + 1;
      }
    }
  }
  const aggregate = Object.fromEntries(modes.map((m) => [m, stats(rows.flatMap((c) => c.ms[m]))]));
  for (const c of rows) {
    c.fasterPinnedRounds = { quickjs: 0, v8: 0 };
    for (let i = 0; i < repetitions; i++)
      c.fasterPinnedRounds[c.ms.quickjs[i] < c.ms.v8[i] ? "quickjs" : "v8"]++;
    for (const m of modes) c.ms[m] = stats(c.ms[m]);
  }
  return {
    method:
      "Local workerd service through Miniflare RPC. Rotating sizes and modes. One fresh guest per call. Configured profiles, no fitting on these trials. The separate durable write, rollback, cross-engine read and destroy checks passed.",
    repetitions,
    warmups,
    rows,
    aggregate,
  };
}
await mkdir("target", { recursive: true });
const worker = await localWorker('export {default,WorkspaceDO} from "../cloudflare/worker.mjs";');
try {
  const service = await worker.getWorker();
  await smoke(service);
  const result = await measure(service);
  const output = holdout ? "target/local-service-holdout.json" : "target/local-service.json";
  await writeFile(output, JSON.stringify(result, null, 2) + "\n");
} finally {
  await worker.dispose();
}
