// Linux, from the repository root after building boxes. BENCH_N is the number of processes per row.
// --check exercises the guest barriers on any OS without reporting memory measurements.
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { availableParallelism, release } from "node:os";
import { basename } from "node:path";
import { localWorker } from "../test/platforms.mjs";

const checkOnly = process.argv[2] === "--check";
assert(
  checkOnly || process.platform === "linux",
  "Residency requires Linux /proc. Use --check to test the barrier only.",
);
const repeats = checkOnly ? 1 : Number(process.env.BENCH_N ?? 5);
assert(Number.isSafeInteger(repeats) && repeats > 0 && repeats <= 100, "BENCH_N must be 1 to 100");
const counts = [1, 4, 8, 16];
const engines = ["quickjs", "v8"];
const bytes = 4096;

// Every guest runs the same source. The observer releases a challenge only after reading /proc.
const guest = `
  if (Object.hasOwn(globalThis, "retained")) throw Error("Guest global was reused");
  const id = read("id", {bytes:true})[0];
  const data = new Uint8Array(${bytes}).fill(id);
  globalThis.retained = { id, data };
  const challenge = await call("pause", id);
  if (globalThis.retained.id !== id || globalThis.retained.data !== data) throw Error("Guest state changed");
  let total = 0;
  for (let i = 0; i < data.length; i++) {
    const value = data[(i + challenge) % data.length];
    if (value !== id) throw Error("Guest memory changed");
    total += value;
  }
  console.log(id, challenge, total);
`;

const entry = `
import { DurableObject } from "cloudflare:workers";
import { Truman, Planner, dynamicEngine, cloudflareEngine } from "./cloudflare.js";
import wasm from "./quickjs.wasm";
import router from "./router.wasm";
export class WorkspaceDO extends DurableObject {}
const code = ${JSON.stringify(guest)};
let host;
export default {
  async fetch(req, env) {
    host ??= new Truman(new Planner(router), [cloudflareEngine(wasm), dynamicEngine(env.LOADER)]);
    const { control, stage, count, implementation } = await req.json();
    const observe = async (phase, held) => {
      const response = await fetch(control + "/" + phase + "/" + held);
      if (!response.ok) throw Error("Memory observer unavailable");
      return await response.json();
    };
    if (stage === "after") return Response.json(await observe("after", 0));
    if (stage === "held") await observe("baseline", 0);
    const ready = Promise.withResolvers(), release = Promise.withResolvers();
    const ids = new Set();
    let held = 0;
    const sandbox = host.sandbox({
      policy: { localOnly: true }, limits: { timeoutMs: 10000, maxToolBytes: 256, maxCalls: 1 },
      tools: {
        pause: {
          local: true, description: "Wait for the residency sample",
          async invoke(id) {
            if (!Number.isSafeInteger(id) || id < 1 || id > count || ids.has(id)) throw Error("Invalid guest");
            ids.add(id);
            if (++held === count) ready.resolve();
            try { return await release.promise; } finally { held--; }
          }
        }
      }
    });
    const runs = Array.from({length:count}, (_, i) => {
      const files = new Map([["id", Uint8Array.of(i + 1)]]);
      return sandbox.evaluate(code, { implementation }, files).then(result => {
        const { decision, calls, output } = result;
        if (decision.implementation !== implementation || decision.target !== "cloudflare" ||
            calls.length !== 1 || calls[0].name !== "pause" || !calls[0].ok)
          throw Error("Invalid residency receipt");
        return output;
      });
    });
    const joined = Promise.all(runs);
    try {
      await Promise.race([ready.promise, joined]);
      if (held !== count) throw Error("Incomplete barrier");
      const challenge = await observe(stage, held);
      if (held !== count) throw Error("A guest escaped the barrier");
      release.resolve(challenge);
      const outputs = await joined;
      if (held !== 0) throw Error("Guest failed to exit");
      return Response.json(outputs);
    } finally {
      release.resolve(-1);
      await Promise.allSettled(runs);
    }
  }
};`;

function maybeExited(operation) {
  try {
    return operation();
  } catch (e) {
    if (e.code !== "ENOENT" && e.code !== "ESRCH") throw e;
  }
}

// Start at this Node process, never enumerate /proc or inspect unrelated workerd instances.
function descendants() {
  const pending = [process.pid],
    found = new Set();
  while (pending.length) {
    const path = "/proc/" + pending.pop() + "/task/";
    for (const tid of maybeExited(() => readdirSync(path)) ?? []) {
      const children = maybeExited(() => readFileSync(path + tid + "/children", "utf8"));
      if (!children?.trim()) continue;
      for (const pid of children.trim().split(/\s+/)) {
        assert(/^\d+$/.test(pid));
        if (found.has(pid)) continue;
        found.add(pid);
        pending.push(pid);
      }
    }
  }
  return found;
}

function newWorkerd(previous) {
  const candidates = [...descendants()].filter((pid) => {
    if (previous.has(pid)) return false;
    const exe = maybeExited(() => readlinkSync("/proc/" + pid + "/exe"));
    return exe && basename(exe) === "workerd";
  });
  assert.equal(candidates.length, 1, "Expected exactly one new Miniflare workerd descendant");
  return candidates[0];
}

function sample(pid) {
  const path = "/proc/" + pid + "/";
  let source = "smaps_rollup",
    text;
  try {
    text = readFileSync(path + source, "utf8");
  } catch (e) {
    if (!["ENOENT", "EACCES", "EPERM"].includes(e.code)) throw e;
    source = "status";
    text = readFileSync(path + source, "utf8");
  }
  const kib = (key) => {
    const value = Number(text.match(new RegExp("^" + key + ":\\s+(\\d+) kB$", "m"))?.[1]);
    assert(Number.isSafeInteger(value) && value > 0, "Missing " + key + " in " + source);
    return value;
  };
  return source === "status"
    ? { source, rss: kib("VmRSS"), pss: null }
    : { source, rss: kib("Rss"), pss: kib("Pss") };
}

async function trial(implementation, count) {
  const previous = checkOnly ? undefined : descendants();
  const mf = await localWorker(entry);
  const id = "/" + randomUUID();
  const steps = [
    ["prime", 1],
    ["baseline", 0],
    ["held", count],
    ["after", 0],
  ];
  const readings = {},
    challenges = {};
  let failure, worker;
  const observer = createServer((req, res) => {
    try {
      const [phase, guests] = steps.shift();
      assert.equal(req.method, "GET");
      assert.equal(req.url, id + "/" + phase + "/" + guests);
      if (!checkOnly) {
        assert.equal(newWorkerd(previous), worker, "The Miniflare workerd process changed");
        const reading = sample(worker);
        if (phase !== "prime") readings[phase] = reading;
      }
      challenges[phase] = randomInt(1, 1 << 24);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(String(challenges[phase]));
    } catch (e) {
      failure = e;
      res.writeHead(500);
      res.end();
    }
  });
  try {
    if (!checkOnly) worker = newWorkerd(previous);
    await new Promise((resolve, reject) => {
      observer.once("error", reject);
      observer.listen(0, "127.0.0.1", resolve);
    });
    const control = "http://127.0.0.1:" + observer.address().port + id;
    async function dispatch(stage, guests) {
      const response = await mf.dispatchFetch("http://localhost/residency", {
        method: "POST",
        body: JSON.stringify({ control, stage, count: guests, implementation }),
      });
      const text = await response.text();
      if (failure) throw failure;
      assert.equal(response.status, 200, implementation + " " + stage + ": " + text.slice(0, 360));
      const result = JSON.parse(text);
      const challenge = challenges[stage];
      assert(Number.isSafeInteger(challenge));
      if (stage === "after") assert.equal(result, challenge);
      else
        assert.deepEqual(
          result,
          Array.from({ length: guests }, (_, i) => [i + 1, challenge, (i + 1) * bytes].join(" ")),
        );
    }
    for (const [stage, guests] of [
      ["prime", 1],
      ["held", count],
      ["after", 0],
    ]) {
      let timer;
      try {
        await Promise.race([
          dispatch(stage, guests),
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("Timed out waiting for " + implementation + " " + stage + " " + guests)),
              15_000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    assert.equal(steps.length, 0);
    return readings;
  } finally {
    observer.closeAllConnections();
    await Promise.all([mf.dispose(), new Promise((resolve) => observer.close(resolve))]);
  }
}

function summary(values) {
  if (values.includes(null)) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const i = Math.floor(sorted.length / 2);
  return { min: sorted[0], median: (sorted[i] + sorted[sorted.length - 1 - i]) / 2, max: sorted.at(-1) };
}

function summarize(samples) {
  return Object.fromEntries(
    ["rss", "pss"].map((key) => {
      const field = (phase) => summary(samples.map((row) => row[phase][key]));
      const growth = (phase) =>
        summary(
          samples.map((row) =>
            row[phase][key] === null || row.baseline[key] === null
              ? null
              : row[phase][key] - row.baseline[key],
          ),
        );
      return [
        key,
        {
          baseline: field("baseline"),
          held: field("held"),
          growth: growth("held"),
          afterGrowth: growth("after"),
        },
      ];
    }),
  );
}

const rows = counts.flatMap((count) =>
  engines.map((implementation) => ({ implementation, guests: count, samples: [] })),
);
for (let round = 0; round < repeats; round++) {
  for (const row of round % 2 ? rows.toReversed() : rows) {
    row.samples.push(await trial(row.implementation, row.guests));
  }
}
const web = createRequire(new URL("../../web/package.json", import.meta.url));
const report = checkOnly
  ? { checkOnly, engines, counts, validated: rows.length }
  : {
      environment: {
        platform: process.platform,
        arch: process.arch,
        kernel: release(),
        availableCpus: availableParallelism(),
        node: process.version,
        miniflare: web("miniflare/package.json").version,
        workerd: web("workerd/package.json").version,
      },
      repeats,
      guestBytes: bytes,
      method: [
        "Fresh Miniflare workerd process per engine, count and repetition. Both engine adapters are loaded. One prime guest of the selected engine completes before baseline.",
        "One request starts fresh sandboxes on a shared parent Worker. Every guest retains a distinct 4 KiB array across a host call. The loopback observer samples before releasing the barrier. All guest data, output, placement and calls are checked.",
        "Values in KiB cover the whole workerd process, including the parent and runtime allocations. Growth is paired against a warmed baseline without live guests. After is sampled on a separate request after all guests finished, without forced collection.",
        "RSS and PSS come from smaps_rollup. When inaccessible, status provides VmRSS and PSS is null. Compare total held and signed growth together. Shared mappings, GC and allocator reuse affect changes.",
      ],
      rows: rows.map((row) => ({ ...row, summary: summarize(row.samples) })),
    };
process.stdout.write(JSON.stringify(report, null, 2) + "\n");
