// Fit one named integer workload. Keep calibration traffic out of user sessions.
import assert from "node:assert/strict";
import { localWorker } from "../test/platforms.mjs";
const repetitions = Number(process.env.BENCH_N ?? 101);
assert.ok(Number.isSafeInteger(repetitions) && repetitions > 0 && repetitions <= 1001);
const warmups = 3;
const training = 11;
const endpoints = [256, 100000];
const tests = [128, 4096, 16384, 32768, 65536, 250000, 1000000];
const implementations = ["quickjs", "v8"];
const modes = [...implementations, "auto"];

// One fresh guest for every call, one worker loader and one common outer timer.
const entry = String.raw`
import { DurableObject } from "cloudflare:workers";
import { Truman, Planner, cloudflareEngine, dynamicEngine } from "./cloudflare.js";
import quickjs from "./quickjs.wasm";
import router from "./router.wasm";
export class WorkspaceDO extends DurableObject {}
let sandbox;
export default {
  async fetch(request,env) {
    const {profiles,iterations,seed,implementation}=await request.json();
    if(profiles){
      const runtime=new Truman(new Planner(router),[
        cloudflareEngine(quickjs,{profile:profiles.quickjs}),
        dynamicEngine(env.LOADER,{profile:profiles.v8}),
      ]);
      sandbox=runtime.sandbox();
      return new Response("ready");
    }
    // The application knows exactly how many steps this particular job requires.
    const code="let n="+seed+"; for(let i=0;i<"+iterations+";i++) n=(Math.imul(n,1664525)+1013904223)>>>0; console.log(n)";
    const result=await sandbox.evaluate(code,{implementation,workUnits:iterations});
    return Response.json({actual:result.decision.implementation,output:result.output});
  }
};`;

const worker = await localWorker(entry);
const call = async (args) => {
  const init = { method: "POST", body: JSON.stringify(args) };
  const start = performance.now();
  const r = await worker.dispatchFetch("http://localhost/", init);
  const text = await r.text();
  const ms = performance.now() - start;
  assert.equal(r.status, 200, text.slice(0, 1024));
  if (args.profiles) return assert.equal(text, "ready");
  const { actual, output } = JSON.parse(text);
  assert.equal(output, reference(args.seed, args.iterations));
  assert.ok(implementations.includes(actual));
  if (args.implementation) assert.equal(actual, args.implementation);
  return { ms, actual };
};
function reference(n, iterations) {
  // At most 2^32 * 1664525 + 1013904223, exact in JS binary64.
  for (let i = 0; i < iterations; i++) n = (n * 1664525 + 1013904223) % 4294967296;
  return String(n);
}
function stats(times) {
  const a = [...times].sort((x, y) => x - y);
  assert.ok(a.length && a.every((x) => x >= 0 && Number.isFinite(x)));
  const p = (q) => +a[Math.ceil(a.length * q) - 1].toFixed(4);
  return {
    n: a.length,
    median: p(0.5),
    p95: p(0.95),
    p99: p(0.99),
    mean: +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(4),
  };
}
const round = (keys, k) => [...keys.slice(k % keys.length), ...keys.slice(0, k % keys.length)];
const cells = (names) => Object.fromEntries(names.map((k) => [k, []]));
async function run() {
  const calibration = endpoints.map(() => cells(implementations));
  await call({ profiles: {} });
  for (let r = 0; r < training + warmups; r++) {
    for (const i of round([0, 1], r)) {
      for (const implementation of round(implementations, r + i)) {
        const { ms } = await call({ seed: r + 1, iterations: endpoints[i], implementation });
        if (r >= warmups) calibration[i][implementation].push(ms);
      }
    }
  }
  const profiles = Object.fromEntries(
    implementations.map((key) => {
      const [lo, hi] = calibration.map((cell) => stats(cell[key]).median);
      const msPerUnit = Math.max(0, (hi - lo) / (endpoints[1] - endpoints[0]));
      return [key, { baseMs: Math.max(0, lo - msPerUnit * endpoints[0]), msPerUnit }];
    }),
  );
  await call({ profiles });
  const cases = tests.map((iterations) => ({ iterations, times: cells(modes), choices: {} }));
  for (let r = 0; r < repetitions + warmups; r++) {
    for (const c of round(cases, r)) {
      const index = tests.indexOf(c.iterations);
      const seed = 1000 + r * tests.length + index;
      for (const mode of round(modes, r + index)) {
        const { ms, actual } = await call({
          seed,
          iterations: c.iterations,
          implementation: mode === "auto" ? undefined : mode,
        });
        if (r >= warmups) {
          c.times[mode].push(ms);
          if (mode === "auto") c.choices[actual] = (c.choices[actual] ?? 0) + 1;
        }
      }
    }
  }
  const combined = Object.fromEntries(modes.map((k) => [k, stats(cases.flatMap((c) => c.times[k]))]));
  for (const c of cases) {
    c.ms = Object.fromEntries(modes.map((k) => [k, stats(c.times[k])]));
    delete c.times;
    c.bestMedian = c.ms.quickjs.median < c.ms.v8.median ? "quickjs" : "v8";
    c.ratioToFasterMedian = +(c.ms.auto.median / c.ms[c.bestMedian].median).toFixed(3);
  }
  return {
    repetitions,
    warmups,
    training,
    endpoints,
    profiles,
    cases,
    combined,
    method:
      "Local workerd with external clock, one request per fresh guest. Per-engine straight line from two calibration medians for this one integer recurrence. Rotating sizes and modes. Test seeds and lengths are disjoint. No measurements from the test feed the router.",
  };
}
try {
  console.log(JSON.stringify(await run(), null, 2));
} finally {
  await worker.dispose();
}
