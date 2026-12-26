// BENCH_N=16 node boxes/bench/lab.mjs --stress --out target/scripts.jsonl
// TRUMAN_BENCH_RELAY must forward to a private Box server. Only generated fixtures are sent.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createTruman, scriptHandler } from "@truman/box/node";
import { BoxClient } from "@truman/box/client";
import { startBoxServer } from "@truman/box/server";
import { cli, InjectedFailure, measure, settings } from "./measure.mjs";

const programs = [
  {
    name: "cpu",
    unseen: [2500, 12000, 80000],
    sizes: [500, 4000, 20000, 60000, 100000],
    body: `let v = seed;
      for (let i = 0; i < size; i++) v = (Math.imul(v, 1664525) + 1013904223) >>> 0;
      console.log(v)`,
    generate(size, seed) {
      let expected = seed;
      for (let i = 0; i < size; i++) expected = (expected * 1664525 + 1013904223) % 4294967296;
      return { input: { size, seed }, expected };
    },
  },
  {
    name: "memory",
    unseen: [65536, 524288, 1572864],
    sizes: [16384, 32768, 262144, 1048576, 2097152],
    body: `const block = new Uint8Array(size);
      block.fill(seed & 255);
      for (let i = 0; i < size; i += 4096) block[i] = i / 4096;
      const copy = block.slice();
      let total = 0;
      for (let i = 0; i < size; i += 4096) total += copy[i] + copy[i + 1];
      console.log(total)`,
    generate(size, seed) {
      let expected = 0;
      for (let i = 0; i < size / 4096; i++) expected += (i % 256) + (seed % 256);
      return { input: { size, seed }, expected };
    },
  },
  {
    name: "transfer",
    unseen: [1024, 8192, 196608],
    sizes: [512, 2048, 16384, 131072, 262144],
    body: `if (data.length !== size || data !== String.fromCharCode(65 + seed % 26).repeat(size))
        throw Error("Broken transfer");
      console.log(data.length)`,
    generate(size, seed) {
      const data = String.fromCharCode(65 + (seed % 26)).repeat(size);
      return { input: { size, seed, data }, expected: size };
    },
  },
  {
    name: "frames",
    unseen: [12, 48, 192],
    sizes: [4, 8, 32, 128, 256],
    body: `let missing = 0;
      for (let i = 1; i < data.length; i++) missing += data[i] - data[i-1] - 1;
      console.log(missing)`,
    generate(size, seed) {
      const data = Array.from({ length: size }, (_, i) => seed + i + Math.floor(i / 3));
      return { input: { size, seed, data }, expected: Math.floor((size - 1) / 3) };
    },
  },
];

// Entirely absent from the training suite. Check the sieve with independent trial division.
const primes = {
  name: "primes",
  sizes: [100, 1000, 12000, 25000, 40000],
  body: `const marked = new Uint8Array(size);
    let count = 0;
    for (let n = 2; n < size; n++) {
      if (marked[n]) continue;
      count++;
      for (let j = n*n; j < size; j += n) marked[j] = 1;
    }
    console.log(count)`,
  generate(size, seed) {
    let expected = 0;
    next: for (let n = 2; n < size; n++) {
      for (let d = 2; d * d <= n; d++) if (n % d === 0) continue next;
      expected++;
    }
    return { input: { size, seed }, expected };
  },
};

export const conditions = [
  "warm",
  "cold-device",
  "busy-device",
  "delayed-remote",
  "timeout-remote",
  "failed-remote",
  "outage",
  "recovery",
];

function handlersFor(host, cold, client, config) {
  const sandbox = host.sandbox();
  const local = { target: "device", implementation: "quickjs", local: true, memoryMiB: 64 };
  const device = scriptHandler(local, { sandbox });
  const fresh = scriptHandler(local, { sandbox: cold.sandbox() });
  const remote = scriptHandler(
    {
      target: config.relay ? "home" : "loopback",
      implementation: "quickjs",
      local: false,
      memoryMiB: 64,
      uploadMbps: config.relay ? 100 : 1000,
    },
    { client },
  );

  let condition,
    warmed = false;
  return {
    condition(label) {
      condition = label;
    },
    handlers: [
      {
        profile: device.profile,
        resources: () => ({ warm: warmed && condition !== "cold-device" }),
        async invoke(input, signal) {
          if (condition === "cold-device") return fresh.invoke(input, signal);
          if (condition === "busy-device") {
            // Enqueue a separate CPU job on the only local worker, outside the measured task's input.
            const load = sandbox.evaluate("let n=0;for(let i=0;i<45000;i++)n=(n+i)>>>0;console.log(n)", {
              signal,
            });
            const [background, output] = await Promise.all([load, device.invoke(input, signal)]);
            assert.equal(background.output, String((45000 * 44999) / 2));
            warmed = true;
            return output;
          }
          const output = await device.invoke(input, signal);
          warmed = true;
          return output;
        },
      },
      {
        profile: remote.profile,
        resources: () => ({ available: condition !== "outage" }),
        async invoke(input, signal) {
          if (condition === "delayed-remote") await delay(20, undefined, { signal });
          if (condition === "timeout-remote") {
            const timeout = AbortSignal.timeout(12);
            try {
              await delay(100, undefined, { signal: AbortSignal.any([timeout, signal]) });
            } catch (error) {
              signal.throwIfAborted();
              if (!timeout.aborted) throw error;
              throw new InjectedFailure("TimeoutError");
            }
            throw Error("Synthetic deadline did not interrupt the delay");
          }
          if (condition === "failed-remote") throw new InjectedFailure("TransportError");
          assert.notEqual(condition, "outage", "Planner sent a job to the offline target");
          return remote.invoke(input, signal);
        },
      },
    ],
  };
}

function workload(program, common, unseen) {
  const { name, sizes, body, generate } = program;
  const code = 'const {size,seed,data}=JSON.parse(read("input.json"));\n' + body;
  const shape = (size) => ({ operation: name, size });
  return {
    ...common,
    name,
    version: createHash("sha256").update(code).digest("hex"),
    maxRemoteBytes: 512 * 1024,
    endpoints: [shape(sizes[0]), shape(sizes.at(-1))],
    cases: (unseen && program.unseen ? program.unseen : sizes.slice(1, -1)).map(shape),
    workUnits: ({ input }) => input.size,
    fixture({ size }, round, seed) {
      // Keep seed and frame numbers at ten digits so byte length cannot reveal the stress phase.
      const { input, expected } = generate(size, 1_000_000_000 + ((seed + round) % 1_000_000_000));
      return {
        items: [{ code, input }],
        verify: (values) => assert.deepEqual(values, [{ output: String(expected) }]),
      };
    },
  };
}

export async function startLabServer() {
  const key = randomBytes(32).toString("hex");
  await mkdir("target", { recursive: true });
  const directory = await mkdtemp("target/lab-");
  const remove = () => rm(directory, { recursive: true, force: true });
  try {
    const server = await startBoxServer({ directory, credentials: { lab: key } });
    return { key, url: server.url, close: () => server.close().finally(remove) };
  } catch (error) {
    await remove();
    throw error;
  }
}

export async function runLab(options = {}) {
  const config = settings(options, 16);
  const { relay, stress } = config;
  if (stress) {
    assert(config.n >= conditions.length, "Stress mode needs at least eight rounds");
    config.condition = (round, n) => conditions[Math.floor((round * conditions.length) / n)];
  }
  const host = await createTruman({ workers: 1, idleMs: 120000 });
  let cold, server;
  try {
    cold = await createTruman({ workers: 1, idleMs: 0 });
    if (!relay && !config.service) server = await startLabServer();
    const endpoint = config.service ?? server;
    const token = relay ? process.env.TRUMAN_BENCH_KEY : endpoint.key;
    const client = new BoxClient({ url: relay ?? endpoint.url, token });
    const common = handlersFor(host, cold, client, config);
    const selected = config.unseen ? [...programs, primes] : programs;
    const operations = selected.map((p) => workload(p, common, config.unseen));
    if (config.experiment) return await config.experiment(host, operations, config);
    const { summary, rows } = await measure(host, operations, config);
    summary.methodology =
      "Synthetic QuickJS scripts with independent answer checks. Wall times include scheduling and transfer. " +
      "Calibration uses each workload's two outer sizes. Latency summaries exclude failures. " +
      "Sent bytes count attempted input to remote handlers, including failures. " +
      (relay ? "Loopback SSH relay." : "Same-host private Box service.") +
      (stress
        ? " Stress phases use fresh local workers, local queue load, a 20 ms injected remote delay, " +
          "a 12 ms timeout, transport failures, outage and recovery. Selectors do not receive phase labels."
        : "");
    return { summary, rows };
  } finally {
    await Promise.all([server?.close(), cold?.close(), host.close()]);
  }
}

if (import.meta.main) await cli(runLab, ["stress", "unseen"]);
