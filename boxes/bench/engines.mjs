// After building the SDK, run from the repository root with Node 24.
// BENCH_N=101 node boxes/bench/engines.mjs >target/results.json
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { availableParallelism, cpus, release } from "node:os";
import { createTruman } from "../dist/node.js";
import { browserSession, localWorker } from "../test/platforms.mjs";

const repetitions = Number(process.env.BENCH_N ?? 101);
if (!Number.isSafeInteger(repetitions) || repetitions < 1) throw new Error("BENCH_N must be a positive integer");
const warmups = Math.min(5, repetitions);
const batchSize = 5;
const source = await readFile(new URL("./workloads.json", import.meta.url));
const fixtures = JSON.parse(source);
const tiny = fixtures.findIndex(f => f.name === "tiny");
assert.ok(tiny >= 0);
const web = createRequire(new URL("../../web/package.json", import.meta.url));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

// This function is installed unchanged on each host. Fixture encoding, host
// creation and compilation are outside each evaluation. Each guest is fresh.
function createRunner(host, fixtures, target) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const staged = fixtures.map(f => new Map(
    Object.entries(f.files).map(([path, text]) => [path, encoder.encode(text)]),
  ));
  const sandbox = host.sandbox({
    tools: { double: { local: true, description: "Double a number", invoke: value => 2 * value } },
  });
  const expectedFile = "abcd".repeat(4096);
  return async (index, implementation) => {
    const { name, code, expected } = fixtures[index];
    const pin = { target, implementation };
    const start = performance.now();
    const result = await sandbox.evaluate(code, pin, staged[index]);
    const elapsed = performance.now() - start;
    const { decision, output, files, calls } = result;
    if (decision.target !== target || decision.implementation !== implementation)
      throw new Error("Incorrect placement for " + name);
    if (output !== expected)
      throw new Error(implementation + " returned an unexpected " + name + " result: " + output);
    if (calls.length !== (name === "tool" ? 1 : 0) || calls.some(c => !c.ok || c.name !== "double"))
      throw new Error("Incorrect tool calls for " + name);
    if (name === "write" && decoder.decode(files.get("result.txt")) !== expectedFile)
      throw new Error("Incorrect staged file");
    return elapsed;
  };
}

// workerd's clock need not advance during a CPU-only script. Use one outside
// clock around the same request path and response size for both engines.
const worker = `
import { DurableObject } from "cloudflare:workers";
import { Truman, Planner, cloudflareEngine, dynamicEngine } from "./cloudflare.js";
import quickjs from "./quickjs.wasm";
import router from "./router.wasm";
export class WorkspaceDO extends DurableObject {}
const fixtures = ${JSON.stringify(fixtures)};
const createRunner = ${createRunner};
let run;
export default {
  async fetch(request, env) {
    if (!run) {
      const host = new Truman(new Planner(router), [cloudflareEngine(quickjs), dynamicEngine(env.LOADER)]);
      run = createRunner(host, fixtures, "cloudflare");
    }
    const [index, engine, count] = await request.json();
    const implementation = engine === 0 ? "quickjs" : "v8";
    for (let i = 0; i < count; i++) await run(index, implementation);
    return Response.json({ count });
  }
};`;

function describe(samples) {
  const xs = [...samples].sort((a, b) => a - b);
  const n = xs.length;
  assert.ok(n > 0 && xs.every(x => Number.isFinite(x) && x >= 0));
  const rank = q => xs[Math.ceil(n * q) - 1];
  return {
    n,
    min: xs[0],
    median: (xs[Math.floor((n - 1) / 2)] + xs[Math.floor(n / 2)]) / 2,
    p95: rank(0.95),
    p99: rank(0.99),
    mean: xs.reduce((a, b) => a + b, 0) / n,
    max: xs[n - 1],
  };
}

const mapEntries = (record, fn) =>
  Object.fromEntries(Object.entries(record).map(([k, v]) => [k, fn(v)]));
const order = (items, offset) => {
  const i = offset % items.length;
  return [...items.slice(i), ...items.slice(0, i)];
};

async function main() {
  const node = await createTruman({ workers: 1, idleMs: 120_000 });
  let browser, mf;
  try {
    const nodeRun = createRunner(node, fixtures, "device");
    const session = await browserSession();
    browser = session.browser;
    const { page, unexpected } = session;
    await page.evaluate(`globalThis.createRunner = ${createRunner}; void 0;`);
    await page.evaluate(async fixtures => {
      const { createTruman } = await import("/browser.js");
      globalThis.host = await createTruman({ workers: 1, idleMs: 120_000 });
      globalThis.run = globalThis.createRunner(globalThis.host, fixtures, "device");
    }, fixtures);
    mf = await localWorker(worker);
    async function dispatch(index, engine, count = 1) {
      const options = { method: "POST", body: JSON.stringify([index, engine, count]) };
      const start = performance.now();
      const response = await mf.dispatchFetch("http://localhost/bench", options);
      const body = await response.text();
      const elapsed = performance.now() - start;
      assert.equal(response.status, 200, body.slice(0, 512));
      assert.equal(JSON.parse(body).count, count);
      return elapsed;
    }

    const engines = {
      "node-quickjs": index => nodeRun(index, "quickjs"),
      "chromium-quickjs": index => page.evaluate(i => globalThis.run(i, "quickjs"), index),
      "workerd-quickjs": index => dispatch(index, 0),
      "workerd-v8": index => dispatch(index, 1),
    };
    const names = Object.keys(engines);
    const indices = fixtures.map((_, i) => i);
    const samplesMs = mapEntries(engines, () => Object.fromEntries(fixtures.map(f => [f.name, []])));
    const coldMs = {};
    await dispatch(tiny, 0, 0); // Prime Miniflare, its connection and the shared parent host.
    for (const name of names) coldMs[name] = await engines[name](tiny);

    const noop = [];
    const batches = { "workerd-quickjs": [], "workerd-v8": [] };
    for (let round = 0; round < warmups + repetitions; round++) {
      const measured = round >= warmups;
      const offset = measured ? round - warmups : round;
      for (const i of order(indices, offset)) {
        for (const name of order(names, offset + i)) {
          const ms = await engines[name](i);
          if (measured) samplesMs[name][fixtures[i].name].push(ms);
        }
      }
      // Five independent tiny evaluations in one fetch amortize dispatch.
      // Keep these separate from the single-request latency distribution.
      const dispatchMs = await dispatch(tiny, offset % 2, 0);
      if (measured) noop.push(dispatchMs);
      for (const engine of order([0, 1], offset)) {
        const ms = await dispatch(tiny, engine, batchSize);
        if (measured) batches[engine === 0 ? "workerd-quickjs" : "workerd-v8"].push(ms / batchSize);
      }
    }
    assert.deepEqual(unexpected, []);
    await page.evaluate(() => globalThis.host.close());
    return {
      format: "truman.engine-benchmark/1",
      environment: {
        os: process.platform, release: release(), arch: process.arch,
        cpu: cpus()[0]?.model, parallelism: availableParallelism(),
        node: process.version, chromium: browser.version(),
        workerd: web("workerd/package.json").version, miniflare: web("miniflare/package.json").version,
        interpreterSha256: sha256(await readFile(new URL("../dist/quickjs.wasm", import.meta.url))),
        routerSha256: sha256(await readFile(new URL("../dist/router.wasm", import.meta.url))),
        workloadsSha256: sha256(source),
      },
      repetitions, warmups,
      method: {
        unit: "milliseconds",
        cold: "First tiny invocation after host setup and asset compilation. Workerd shares one primed parent.",
        warm: "Sequential fresh guests, warmed hosts. Workload and engine order rotate each round. Nearest-rank p95 and p99.",
        device: "Host clock around sandbox.evaluate. Includes the worker handoff, excludes Playwright transport and assertions.",
        workerd: "Local Miniflare dispatch through response text. Includes validation in a shared parent Worker. No WAN.",
        batch: "Per-evaluation mean within a request of sequential fresh tiny guests. No baseline subtraction.",
      },
      coldMs,
      summaryMs: mapEntries(samplesMs, engine => mapEntries(engine, describe)),
      workerdDispatch: {
        noopMs: describe(noop), batchSize,
        tinyPerEvaluationMs: mapEntries(batches, describe),
        noopSamplesMs: noop, tinyPerEvaluationSamplesMs: batches,
      },
      samplesMs,
    };
  } finally {
    await Promise.all([node.close(), browser?.close(), mf?.dispose()]);
  }
}

process.stdout.write(JSON.stringify(await main(), null, 2) + "\n");
