// Decision cost in isolation. No dispatcher, worker jobs, feedback or simulated completion times.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { CompactPredictor, LearnedRouter, NeuralPredictor, ProjectPredictor } from "@truman/box/node";

function stats(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (p) => sorted[Math.ceil(sorted.length * p) - 1];
  return {
    n: sorted.length,
    meanMs: values.reduce((s, v) => s + v, 0) / values.length,
    p50Ms: at(0.5),
    p95Ms: at(0.95),
    p99Ms: at(0.99),
  };
}

export async function score({ input, model, rounds = "1", concurrency = "1", "cpu-threads": threads = "1" }) {
  const n = Number(rounds);
  const width = Number(concurrency);
  assert(Number.isSafeInteger(n) && n >= 1 && n <= 100, "Expected 1–100 rounds");
  assert(Number.isSafeInteger(width) && width >= 1 && width <= 64, "Expected 1–64 concurrent requests");
  const file = await readFile(input);
  const contexts = (input.endsWith(".gz") ? gunzipSync(file) : file)
    .toString()
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((row) => row.phase === "trial" && row.context.options.length > 1)
    .map((row) => row.context);
  assert(contexts.length >= 2, "Need at least two nontrivial trials");
  const start = performance.now();
  const compact = model.endsWith(".json");
  const weights = compact && JSON.parse(await readFile(model, "utf8"));
  const Dense = weights.format === "truman.project/1" ? ProjectPredictor : CompactPredictor;
  const device = compact ? "js" : (process.env.TRUMAN_DEVICE ?? "cpu");
  const predictor = compact
    ? new Dense(weights)
    : await NeuralPredictor.open({
        python: process.env.TRUMAN_PYTHON ?? "python3",
        cwd: process.env.TRUMAN_PYTHON_CWD,
        device,
        cpuThreads: Number(threads),
        checkpoint: resolve(model),
      });
  try {
    const router = new LearnedRouter({ mode: "live", predictor });
    const signals = Array.from({ length: width }, () => new AbortController().signal);
    const setupMs = performance.now() - start;
    const once = async (context, i) => {
      const before = performance.now();
      const choice = await router.choose(context, signals[i]);
      const ms = performance.now() - before;
      assert.equal(choice.ranking.predictions.length, context.options.length);
      assert.equal(choice.ranking.recommended, choice.index);
      return ms;
    };
    const firstMs = await once(contexts[0], 0);
    const group = (offset) => Promise.all(contexts.slice(offset, offset + width).map(once));
    await group(0);
    const times = [];
    const ready = performance.now();
    for (let i = 0; i < n; i++) {
      for (let offset = 0; offset < contexts.length; offset += width) times.push(...(await group(offset)));
    }
    await router.flush();
    const totalMs = performance.now() - ready;
    return {
      device,
      ...(!compact && { cpuThreads: Number(threads) }),
      concurrency: width,
      setupMs,
      firstMs,
      totalMs,
      requestsPerSecond: (times.length * 1000) / totalMs,
      ...stats(times),
    };
  } finally {
    await predictor.close?.();
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      input: { type: "string" },
      model: { type: "string" },
      rounds: { type: "string" },
      concurrency: { type: "string" },
      "cpu-threads": { type: "string" },
    },
  });
  console.log(JSON.stringify(await score(values)));
}
